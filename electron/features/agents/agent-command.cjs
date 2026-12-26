const ROUTING_MESSAGE = '模型由模型路由决定，请在模型路由中更改。';
const routingCommand = name => ['model', 'effort', 'fast'].includes(name);
// Claude Code's `/config model=…` (also /settings) changes the model as /model does, and in the owner's global settings.
const routingText = text => typeof text === 'string'
  && (/^\/(?:model|effort|fast)(?:\s|$)/.test(text.trim()) || /^\/(?:config|settings)\s(?:[^]*\s)?[Mm][Oo][Dd][Ee][Ll]=/.test(text.trim()));
const routingPatch = patch => ['model', 'effort', 'fast'].some(key => Object.hasOwn(patch, key));
const routingOwned = () => Object.assign(new Error(ROUTING_MESSAGE), { code: 'routing-owned' });

module.exports = { routingCommand, routingText, routingPatch, routingOwned };
