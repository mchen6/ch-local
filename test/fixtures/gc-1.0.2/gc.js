'use strict';
const fs = require('node:fs');
const path = require('node:path');
const packKey = (packages) => {
  const names = Object.keys(packages);
  const hash = require('node:crypto').createHash('sha256').update(names.slice().sort().map((n) => `${n}@${packages[n]}`).join('\n')).digest('hex').slice(0, 8);
  return `${packages[names[0]]}+${hash}`;
};
const {readModulesRecord} = require('./module-record');
const store = require('./module-store');
const {removeAside} = require('./aside');
const {SCOPE} = require('./names');

const {machineId} = require('./machine');
const {HEARTBEAT_MS, STALE_MS, hostTag} = require('./run-liveness');

const onThisMachine = (run, hostname, machine = machineId()) => (run.machine != null ? run.machine === machine : run.host === hostTag(hostname));

function liveRuns(where, {alive, hostname, now = Date.now(), machine = machineId(), sameMachine = false, unreadable: skip = null} = {}) {
  if (typeof alive !== 'function') throw new Error('liveRuns: alive is required');
  const unreadable = (what, err) => Object.assign(new Error(`${what} could not be read (${err.code || err.message}); nothing was collected`), {unknown: true});
  let names = [];
  try { names = fs.readdirSync(where.run); } catch (err) { if (err.code !== 'ENOENT') throw unreadable(where.run, err); }
  const out = [];
  for (const name of names) {
    let run = null;
    let mtime = 0;
    const file = path.join(where.run, name, 'run.json');
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); mtime = fs.statSync(file).mtimeMs; } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') continue;
      if (skip != null) { skip(name); continue; }
      throw unreadable(file, err);
    }
    try { run = JSON.parse(raw); } catch (err) {
      if (skip != null) { skip(name); continue; }
      throw unreadable(file, err);
    }
    if (run == null || typeof run.loaded !== 'object' || run.loaded == null) continue;
    const thisMachine = onThisMachine(run, hostname, machine);
    const live = thisMachine
      ? ((Number.isInteger(run.pid) && alive(run.pid)) || (Number.isInteger(run.childPid) && alive(run.childPid)))
      : now - mtime < STALE_MS;
    if (live && (thisMachine || !sameMachine)) out.push(run);
  }
  return out;
}

function keptRecord(file, read) {
  try { fs.accessSync(file, fs.constants.R_OK); } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return {record: null};
    return {problem: `${file} could not be read (${err.code || err.message}); nothing was collected`};
  }
  try {
    fs.readFileSync(file);
  } catch (err) {
    return {problem: `${file} could not be read (${err.code || err.message}); nothing was collected`};
  }
  try { return {record: read(file)}; } catch (err) { return {record: null}; }
}

function keepOldTreesAside(where, {alive, hostname, now = Date.now(), machine = machineId()} = {}) {
  if (typeof alive !== 'function') throw new Error('keepOldTreesAside: alive is required');
  if (!fs.existsSync(where.packsDir)) return {};
  let runs;
  try { runs = liveRuns(where, {alive, hostname, now, machine}); } catch (err) { return {problem: err.message}; }
  const fromBefore = runs.some((r) => Object.values(r.loaded).some((v) => typeof v === 'string' && /\+[0-9a-f]{8}$/.test(v)));
  if (fromBefore) return {waiting: true};
  const keptAt = `${where.packsDir}.migrated-${new Date(now).toISOString().replace(/[:.]/g, '-')}`;
  try { fs.renameSync(where.packsDir, keptAt); } catch (err) { return {problem: `${where.packsDir} could not be kept aside (${err.code || err.message}); it is left where it is`}; }
  return {keptAt};
}

function collectStore(where, {alive, hostname, now = Date.now(), machine = machineId()} = {}) {
  if (typeof alive !== 'function') throw new Error('collectStore: alive is required');
  const keep = new Map();
  const keepRec = (r, why) => {
    if (r == null) return;
    for (const p of Object.values(r.packs || {})) for (const [m, v] of Object.entries(p.modules || {})) if (!keep.has(`${m}@${v}`)) keep.set(`${m}@${v}`, why);
    for (const p of Object.values(r.held || {})) for (const [m, v] of Object.entries(p.modules || {})) if (!keep.has(`${m}@${v}`)) keep.set(`${m}@${v}`, 'held');
  };
  try { keepRec(readModulesRecord(where), 'current'); } catch (err) { return {removed: [], kept: [], problem: err.message}; }
  const kept0 = keptRecord(where.previousModulesRecord, (file) => readModulesRecord({modulesRecord: file}));
  if (kept0.problem != null) return {removed: [], kept: [], problem: kept0.problem};
  keepRec(kept0.record, 'rollback');
  const running = new Set();
  try {
    for (const run of liveRuns(where, {alive, hostname, now, machine})) {
      for (const [m, vs] of Object.entries(run.loaded)) {
        for (const v of [].concat(vs)) {
          if (typeof v !== 'string') continue;
          running.add(`${m}@${v}`);
          if (!keep.has(`${m}@${v}`)) keep.set(`${m}@${v}`, 'running');
        }
      }
    }
  } catch (err) { return {removed: [], kept: [], problem: err.message}; }
  const removed = [];
  const kept = [];
  const gone = (at, marker = null) => {
    try {
      if (marker != null) fs.rmSync(marker, {force: true});
      removeAside(at);
      removed.push(at);
    } catch (err) { kept.push({dir: at, why: `could not remove (${err.code || err.message})`}); }
  };
  const list = (dir) => { try { return fs.readdirSync(dir, {withFileTypes: true}); } catch (err) { return []; } };
  const collectModule = (name, dir) => {
    const entries = list(dir);
    const versions = new Set(entries.filter((e) => e.isDirectory() && store.storeVersion(e.name)).map((e) => e.name));
    for (const e of entries) {
      const at = path.join(dir, e.name);
      if (versions.has(e.name)) {
        const why = keep.get(`${name}@${e.name}`);
        let complete;
        try { complete = store.isComplete(where, name, e.name); } catch (err) { kept.push({dir: at, why: `could not be read (${err.code || err.message})`}); continue; }
        if (why != null && complete) { kept.push({dir: at, why}); continue; }
        if (running.has(`${name}@${e.name}`)) { kept.push({dir: at, why: 'running (incomplete)'}); continue; }
        gone(at, `${at}.json`);
        continue;
      }
      const marker = /^(.+)\.json$/.exec(e.name);
      if (marker != null && e.isFile() && versions.has(marker[1])) continue;
      gone(at);
    }
    try { if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir); } catch (err) { /* in use or gone */ }
  };
  for (const top of list(where.moduleStore)) {
    const at = path.join(where.moduleStore, top.name);
    if (top.isDirectory() && SCOPE.test(top.name)) {
      for (const e of list(at)) {
        const name = `${top.name}/${e.name}`;
        if (e.isDirectory() && store.PACKAGE.test(name)) collectModule(name, path.join(at, e.name));
        else gone(path.join(at, e.name));
      }
      try { if (fs.readdirSync(at).length === 0) fs.rmdirSync(at); } catch (err) { /* in use or gone */ }
    } else if (top.isDirectory() && !top.name.startsWith('@') && store.PACKAGE.test(top.name)) {
      collectModule(top.name, at);
    } else {
      gone(at);
    }
  }
  const own = collectOwn(where, {alive, hostname, now, machine});
  return {removed: removed.concat(own.removed), kept: kept.concat(own.kept), ...(own.problem != null ? {ownProblem: own.problem} : {})};
}

const TREE = /^[0-9a-f]{64}$/;
function collectOwn(where, {alive, hostname, now = Date.now(), machine = machineId()} = {}) {
  const {readOwnRecord} = require('./own-record');
  const {markerOf} = require('./own-tree');
  const keep = new Set();
  try {
    const record = readOwnRecord(where);
    if (record != null) for (const [name, e] of Object.entries(record.modules)) keep.add(`${name}\0${e.tree}`);
  } catch (err) { return {removed: [], kept: [], problem: err.message}; }
  try {
    for (const run of liveRuns(where, {alive, hostname, now, machine})) {
      for (const [m, vs] of Object.entries(run.loaded)) for (const v of [].concat(vs)) if (typeof v === 'string' && TREE.test(v)) keep.add(`${m}\0${v}`);
    }
  } catch (err) { return {removed: [], kept: [], problem: err.message}; }
  const removed = [];
  const kept = [];
  const list = (dir) => { try { return fs.readdirSync(dir, {withFileTypes: true}); } catch (err) { return []; } };
  const collectName = (name, dir) => {
    for (const e of list(dir)) {
      if (!e.isDirectory() || !TREE.test(e.name)) continue;
      const at = path.join(dir, e.name);
      if (keep.has(`${name}\0${e.name}`)) { kept.push({dir: at, why: 'in use'}); continue; }
      const marker = markerOf(where, name, e.name);
      let mine = false;
      try { const m = JSON.parse(fs.readFileSync(marker, 'utf8')); mine = m != null && m.name === name && m.tree === e.name; } catch (err) { mine = false; }
      if (!mine) { kept.push({dir: at, why: 'not marked as ch-local\'s'}); continue; }
      try {
        require('./own-tree').unlockTree(at);
        fs.rmSync(marker, {force: true});
        removeAside(at);
        removed.push(at);
      } catch (err) { kept.push({dir: at, why: `could not remove (${err.code || err.message})`}); }
    }
    try { if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir); } catch (err) { /* in use or gone */ }
  };
  for (const top of list(where.own)) {
    if (!top.isDirectory()) continue;
    const at = path.join(where.own, top.name);
    if (SCOPE.test(top.name)) {
      for (const e of list(at)) if (e.isDirectory() && store.PACKAGE.test(`${top.name}/${e.name}`)) collectName(`${top.name}/${e.name}`, path.join(at, e.name));
      try { if (fs.readdirSync(at).length === 0) fs.rmdirSync(at); } catch (err) { /* in use or gone */ }
    } else if (!top.name.startsWith('@') && store.PACKAGE.test(top.name)) {
      collectName(top.name, at);
    }
  }
  return {removed, kept};
}

module.exports = {keepOldTreesAside, collectStore, collectOwn, liveRuns, onThisMachine, packKey, hostTag, HEARTBEAT_MS, STALE_MS};
