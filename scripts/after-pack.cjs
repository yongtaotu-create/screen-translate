const fs = require('node:fs');
const path = require('node:path');

// 移除未使用的 GPU/WebGPU DLL 与超大开源许可文本以大幅缩减便携版体积
exports.default = async function afterPack(context) {
  const outDir = context.appOutDir;
  const targets = [
    'LICENSES.chromium.html',
    'dxcompiler.dll',
    'dxil.dll',
    path.join('resources', 'app.asar.unpacked', 'node_modules', 'onnxruntime-node', 'bin', 'napi-v6', 'win32', 'x64', 'DirectML.dll'),
    path.join('resources', 'app.asar.unpacked', 'node_modules', 'onnxruntime-node', 'bin', 'napi-v6', 'win32', 'x64', 'dxcompiler.dll')
  ];
  for (const rel of targets) {
    const full = path.join(outDir, rel);
    if (fs.existsSync(full)) {
      fs.rmSync(full, { force: true });
      console.log('afterPack removed unused file:', rel);
    }
  }
};
