// The redactor run-steps needs, on the project's own scrubber: home folders and user names become <home> and <user>,
// keys and tokens <secret>. The caller passes its homes and users; this file reads nothing itself. Node only.
const { scrubText } = require('../agents/skill-privacy.cjs');

const stepRedactor = ({ homes = [], users = [] } = {}) => value => scrubText(value, { homes, users }).text;

module.exports = { stepRedactor };
