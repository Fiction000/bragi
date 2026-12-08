'use strict';
// The writing folder the settings file names, read when it is asked for. Settings → open another place rewrites the file while
// the app runs, so no earlier answer is kept. null when the file cannot be read or the folder is not there.
const fs = require('node:fs');
const path = require('node:path');

function savedPlace(configFile) {
  try {
    const { vault } = JSON.parse(fs.readFileSync(configFile, 'utf8')) ?? {};
    return typeof vault === 'string' && path.isAbsolute(vault) && fs.statSync(vault).isDirectory() ? vault : null;
  } catch { return null; }
}

module.exports = { savedPlace };
