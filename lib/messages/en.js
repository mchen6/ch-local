'use strict';
// ch-local's user-facing English, one table: id -> template with {name}
// placeholders (lib/locale.js renders them). Filled as the commands move to
// it; English output is byte for byte what each site said inline before.

module.exports = {
  // The questions a command asks at a terminal (written to stderr). Their
  // answer keys, [y/N] and yes/no, are what the user types: never translated.
  'ask.loosen': 'Loosen {name} from {from} to {to}? This is kept until you change it back. [y/N] ',
  'ask.rollbackSecurity': 'ch-local {from} is a security fix: {fixes}. Roll back to {to} anyway? (yes/no) ',
  'ask.resetLoosens': 'Reset every setting to its default? This loosens: {what}. (A module\'s settings are kept.) [y/N] ',
  'ask.addModule': 'Add it? [y/N] ',
  'ask.moduleValue': '{setting} for {module} ({allowed}): ',
  'ask.moduleChange': 'Change {setting} for {module} from {from} to {to}? [y/N] ',
  'value.unset': 'unset',
  'ask.uninstallKeep': 'Remove the client entries and the program, keeping the data? (yes/no) ',
  'ask.uninstall': 'Remove the client entries and ch-local\'s files in {home}? (yes/no) ',
  'ask.upgrade': 'Upgrade to {to}? (yes/no) ',
  'ask.ghToken': 'Use your gh login\'s token for {module}? {rights} [y/N] (input hidden): ',
  // ({rights} in ask.ghToken: one of these three, by the token's kind)
  'value.ghWrite': 'It can write to every repository you can; a read-only token is narrower (answer N to paste one).',
  'value.ghFineGrained': 'It is a fine-grained token: its rights are the ones chosen when it was made.',
  'value.ghUnknown': 'Its rights could not be read.',
  'ask.credential': '{variable} for {module} (input hidden): ',
  'ask.majorCaller': '{module} {from} -> {to} is a major version: it may change how it works.\nThese installed modules call it:\n{callers}\nUpdate {module} anyway? [y/N] ',
  'ask.packNewerMajor': '{module} {from} is installed, a newer major version than the pack "{pack}" was released with ({to}).\n{callers}Install the pack anyway? [y/N] ',
  'ask.packCallers': 'These modules of the pack call it and may not work with it:\n{list}\n'
};
