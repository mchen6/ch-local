'use strict';
// Which code of the callee runs: the smoke test edits this word, then adds the module again.
module.exports = async () => ({output: {which: 'first'}});
