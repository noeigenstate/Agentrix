const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createProjectHandoff } = require('../electron/app/project-handoff.cjs');
const { setThumbnailer } = require('../electron/conversation.cjs');

