//gulpfile.js
const { src, dest, parallel } = require('gulp');

function copyIcons() {
  return src('src/nodes/**/*.png')
    .pipe(dest('dist/nodes/'));
}

// The deferred-memory Python helpers ship next to the compiled module that spawns them.
function copyDeferredPython() {
  return src('src/deferred/python/*.py')
    .pipe(dest('dist/deferred/python/'));
}

exports.default = parallel(copyIcons, copyDeferredPython);
exports['build:icons'] = parallel(copyIcons, copyDeferredPython);
exports.build = parallel(copyIcons, copyDeferredPython);
