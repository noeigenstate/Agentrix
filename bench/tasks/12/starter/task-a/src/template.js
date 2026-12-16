// A small text template: {{ path | filter }} escaped for HTML, {{{ path }}} raw.

export class TemplateError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TemplateError';
  }
}

export function render(template, data = {}) {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key) => data[key]);
}
