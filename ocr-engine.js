const path = require('node:path');
const fs = require('node:fs');
const { createRequire } = require('node:module');

const BASE_SIZE = 32;
const MAX_DETECT_SIDE = 1600;
const MIN_SMALL_SIDE = 640;

function resolveModelPaths(appDir) {
  const candidates = [
    process.resourcesPath ? path.join(process.resourcesPath, 'ocr-models') : null,
    path.join(appDir, 'assets', 'ocr-models')
  ].filter(Boolean);

  for (const dir of candidates) {
    const detectionPath = path.join(dir, 'ch_PP-OCRv4_det_infer.onnx');
    const recognitionPath = path.join(dir, 'ch_PP-OCRv4_rec_infer.onnx');
    const dictionaryPath = path.join(dir, 'ppocr_keys_v1.txt');
    if (fs.existsSync(detectionPath) && fs.existsSync(recognitionPath) && fs.existsSync(dictionaryPath)) {
      return { detectionPath, recognitionPath, dictionaryPath };
    }
  }
  return undefined;
}

class PaddleOcrEngine {
  constructor(appDir = __dirname) {
    this.appDir = appDir;
    this.ocrPromise = undefined;
    this.idleTimer = undefined;
    this.sharpModule = undefined;
  }

  async getSharp() {
    if (!this.sharpModule) {
      const ocrEntry = path.join(this.appDir, 'node_modules', '@gutenye', 'ocr-node', 'build', 'index.js');
      let resolvedEntry = ocrEntry;
      try { resolvedEntry = fs.realpathSync(ocrEntry); } catch (_) {}
      let sharp;
      try {
        sharp = createRequire(resolvedEntry)('sharp');
      } catch (_) {
        sharp = require('sharp');
      }
      this.sharpModule = sharp.default || sharp;
    }
    return this.sharpModule;
  }

  async getInstance() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    if (!this.ocrPromise) {
      this.ocrPromise = (async () => {
        const { default: Ocr } = await import('@gutenye/ocr-node');
        const models = resolveModelPaths(this.appDir);
        const options = models ? { models } : {};
        return Ocr.create(options);
      })().catch(error => {
        this.ocrPromise = undefined;
        throw error;
      });
    }
    return this.ocrPromise;
  }

  scheduleIdleRelease(ms = 60000) {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      this.ocrPromise = undefined;
    }, ms);
    this.idleTimer.unref?.();
  }

  reset() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    this.ocrPromise = undefined;
  }

  /**
   * 识别 PNG/JPG Buffer，返回原始截图坐标系的逐行文本与边界框。
   * 内部会：
   * 1. 对极小截图适度放大（提升小字识别率），对超大截图限制最长边（保障速度）
   * 2. 在右下角补齐到 32 的倍数并加 16px 边缘留白，彻底消除贴边文字漏检和 contain 偏移
   */
  async recognize(imageBuffer) {
    const [ocr, sharp] = await Promise.all([this.getInstance(), this.getSharp()]);
    const meta = await sharp(imageBuffer).metadata();
    const origW = Math.max(1, meta.width || 1);
    const origH = Math.max(1, meta.height || 1);

    let scale = 1;
    const maxSide = Math.max(origW, origH);
    const minSide = Math.min(origW, origH);
    if (maxSide > MAX_DETECT_SIDE) {
      scale = MAX_DETECT_SIDE / maxSide;
    } else if (maxSide < MIN_SMALL_SIDE || minSide < 120) {
      scale = Math.min(2, MAX_DETECT_SIDE / maxSide);
    }

    const scaledW = Math.max(1, Math.round(origW * scale));
    const scaledH = Math.max(1, Math.round(origH * scale));
    // 加一圈小边距防止贴边字符被 DBNet 漏掉，再右下角补齐到 32 的倍数
    const pad = 16;
    const paddedW = Math.ceil((scaledW + pad * 2) / BASE_SIZE) * BASE_SIZE;
    const paddedH = Math.ceil((scaledH + pad * 2) / BASE_SIZE) * BASE_SIZE;
    const extendRight = paddedW - scaledW - pad;
    const extendBottom = paddedH - scaledH - pad;

    // 采样左上角 1px 背景色作为补边色，避免纯黑/纯白补边在边缘制造虚假边界
    const cornerSample = await sharp(imageBuffer)
      .extract({ left: 0, top: 0, width: 1, height: 1 })
      .ensureAlpha(1)
      .raw()
      .toBuffer();
    const bg = { r: cornerSample[0], g: cornerSample[1], b: cornerSample[2], alpha: 1 };

    let pipeline = sharp(imageBuffer);
    if (scale !== 1) {
      pipeline = pipeline.resize({ width: scaledW, height: scaledH, kernel: 'lanczos3' });
    }
    const { data, info } = await pipeline
      .extend({ top: pad, left: pad, right: extendRight, bottom: extendBottom, background: bg })
      .ensureAlpha(1)
      .raw()
      .toBuffer({ resolveWithObject: true });

    const result = await ocr.detect({
      data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
      width: info.width,
      height: info.height
    });

    const scaleX = info.width / Math.max(1, result.resizedImageWidth || info.width);
    const scaleY = info.height / Math.max(1, result.resizedImageHeight || info.height);

    const lines = [];
    for (const item of result.texts || []) {
      const text = typeof item.text === 'string' ? item.text.trim() : '';
      if (!text || !Array.isArray(item.box) || item.box.length < 4) continue;
      const xs = item.box.map(pt => (pt[0] * scaleX - pad) / scale);
      const ys = item.box.map(pt => (pt[1] * scaleY - pad) / scale);
      const x0 = Math.max(0, Math.min(...xs));
      const y0 = Math.max(0, Math.min(...ys));
      const x1 = Math.min(origW, Math.max(...xs));
      const y1 = Math.min(origH, Math.max(...ys));
      if (x1 - x0 < 2 || y1 - y0 < 2) continue;
      lines.push({
        text,
        confidence: typeof item.mean === 'number' ? item.mean : 1,
        bbox: { x0, y0, x1, y1 }
      });
    }

    lines.sort((a, b) => {
      const midA = (a.bbox.y0 + a.bbox.y1) / 2;
      const midB = (b.bbox.y0 + b.bbox.y1) / 2;
      const avgH = Math.min(a.bbox.y1 - a.bbox.y0, b.bbox.y1 - b.bbox.y0);
      if (Math.abs(midA - midB) <= Math.max(6, avgH * 0.45)) return a.bbox.x0 - b.bbox.x0;
      return a.bbox.y0 - b.bbox.y0;
    });

    return {
      text: lines.map(l => l.text).join('\n'),
      lines,
      width: origW,
      height: origH
    };
  }
}

module.exports = { PaddleOcrEngine, resolveModelPaths };
