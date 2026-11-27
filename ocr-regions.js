function joinLinesForTranslation(lines) {
  if (lines.length <= 1) return lines[0]?.text || '';
  let out = lines[0].text;
  for (let i = 1; i < lines.length; i++) {
    const next = lines[i].text;
    if (!next) continue;
    // 英文断词连字符：如 "trans-\nlation" -> "translation"
    if (/[A-Za-z]-$/.test(out) && /^[A-Za-z]/.test(next)) {
      out = out.slice(0, -1) + next;
    } else if (/[\p{Script=Han}]$/u.test(out) && /^[\p{Script=Han}]/u.test(next)) {
      // 中文段落跨行直接拼接，不插空格
      out += next;
    } else if (/[.!?。！？：:]$/.test(out)) {
      out += ' ' + next;
    } else {
      out += ' ' + next;
    }
  }
  return out;
}

function median(values) {
  if (!values.length) return 14;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function extractRawLines(data, scale) {
  const source = Array.isArray(data?.lines)
    ? data.lines
    : (data?.blocks || [])
        .flatMap(block => block.paragraphs || [])
        .flatMap(paragraph => paragraph.lines || []);

  return source
    .filter(line => line.text?.trim() && line.bbox && Number.isFinite(line.bbox.x0) && /[\p{L}\p{N}]/u.test(line.text))
    .map(line => ({
      text: line.text.trim(),
      bbox: {
        x0: line.bbox.x0 / scale,
        y0: line.bbox.y0 / scale,
        x1: line.bbox.x1 / scale,
        y1: line.bbox.y1 / scale
      }
    }));
}

// 合并同一水平行上紧邻的碎片（例如被空格或轻微间距拆开的同一句话）
function mergeHorizontalFragments(rawLines) {
  if (rawLines.length <= 1) return rawLines;
  const sorted = [...rawLines].sort((a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0);
  const rows = [];
  for (const line of sorted) {
    const h = Math.max(1, line.bbox.y1 - line.bbox.y0);
    const cy = (line.bbox.y0 + line.bbox.y1) / 2;
    let placed = false;
    for (const row of rows) {
      const ref = row[0];
      const refH = Math.max(1, ref.bbox.y1 - ref.bbox.y0);
      const refCy = (ref.bbox.y0 + ref.bbox.y1) / 2;
      const overlapY = Math.min(line.bbox.y1, ref.bbox.y1) - Math.max(line.bbox.y0, ref.bbox.y0);
      const minH = Math.min(h, refH);
      const ratioH = Math.max(h, refH) / minH;
      if (ratioH <= 1.45 && (overlapY >= minH * 0.5 || Math.abs(cy - refCy) <= minH * 0.35)) {
        row.push(line);
        placed = true;
        break;
      }
    }
    if (!placed) rows.push([line]);
  }

  const merged = [];
  for (const row of rows) {
    row.sort((a, b) => a.bbox.x0 - b.bbox.x0);
    let current = row[0];
    for (let i = 1; i < row.length; i++) {
      const next = row[i];
      const curH = Math.max(1, current.bbox.y1 - current.bbox.y0);
      const nextH = Math.max(1, next.bbox.y1 - next.bbox.y0);
      const avgH = (curH + nextH) / 2;
      const gapX = next.bbox.x0 - current.bbox.x1;
      // 同一行内水平距离很小（<= 1.1 倍行高）才拼回同一行；分栏/表格列保留独立
      if (gapX >= -avgH * 0.4 && gapX <= Math.max(10, avgH * 1.1)) {
        const sep = (/[\p{Script=Han}]$/u.test(current.text) && /^[\p{Script=Han}]/u.test(next.text)) ? '' : ' ';
        current = {
          text: `${current.text}${sep}${next.text}`,
          bbox: {
            x0: Math.min(current.bbox.x0, next.bbox.x0),
            y0: Math.min(current.bbox.y0, next.bbox.y0),
            x1: Math.max(current.bbox.x1, next.bbox.x1),
            y1: Math.max(current.bbox.y1, next.bbox.y1)
          }
        };
      } else {
        merged.push(current);
        current = next;
      }
    }
    merged.push(current);
  }
  return merged;
}

function collectRegions(data, scale = 1, maxRegions = 12) {
  const rawLines = extractRawLines(data, scale);
  const lines = mergeHorizontalFragments(rawLines)
    .sort((a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0);

  const groups = [];
  for (const line of lines) {
    const height = Math.max(1, line.bbox.y1 - line.bbox.y0);
    let bestGroup = null;
    let bestGap = Infinity;

    for (const group of groups) {
      const last = group.lines.at(-1);
      const lastHeight = Math.max(1, last.bbox.y1 - last.bbox.y0);
      const avgH = (height + lastHeight) / 2;
      const heightRatio = Math.max(height, lastHeight) / Math.min(height, lastHeight);
      // 标题和正文（字号差异大）不要强行合并，避免字号大大小小
      if (heightRatio > 1.38) continue;

      const gap = line.bbox.y0 - last.bbox.y1;
      if (gap < -avgH * 0.35 || gap > Math.max(6, avgH * 0.65)) continue;

      const leftAligned = Math.abs(line.bbox.x0 - last.bbox.x0) <= Math.max(24, avgH * 1.8);
      const centerAligned = Math.abs((line.bbox.x0 + line.bbox.x1) / 2 - (last.bbox.x0 + last.bbox.x1) / 2) <= Math.max(18, avgH * 1.2);
      const overlapX = Math.min(line.bbox.x1, last.bbox.x1) - Math.max(line.bbox.x0, last.bbox.x0);
      const hasHorizontalOverlap = overlapX > 0;

      if ((leftAligned || centerAligned) && hasHorizontalOverlap && gap < bestGap) {
        bestGap = gap;
        bestGroup = group;
      }
    }

    if (bestGroup) bestGroup.lines.push(line);
    else groups.push({ lines: [line] });
  }

  groups.sort((a, b) => a.lines[0].bbox.y0 - b.lines[0].bbox.y0 || a.lines[0].bbox.x0 - b.lines[0].bbox.x0);

  while (groups.length > maxRegions) {
    let index = 0, smallestGap = Infinity;
    for (let i = 0; i < groups.length - 1; i++) {
      const left = groups[i].lines.at(-1).bbox;
      const right = groups[i + 1].lines[0].bbox;
      const gap = Math.max(0, right.y0 - left.y1) + Math.abs(left.x0 - right.x0) * 0.25;
      if (gap < smallestGap) { smallestGap = gap; index = i; }
    }
    groups[index].lines.push(...groups[index + 1].lines);
    groups.splice(index + 1, 1);
  }

  return groups.map(group => {
    const lineHeights = group.lines.map(l => Math.max(8, l.bbox.y1 - l.bbox.y0));
    return {
      text: group.lines.map(line => line.text).join('\n'),
      translateText: joinLinesForTranslation(group.lines),
      lineHeight: median(lineHeights),
      lineCount: group.lines.length,
      bbox: {
        x0: Math.min(...group.lines.map(line => line.bbox.x0)),
        y0: Math.min(...group.lines.map(line => line.bbox.y0)),
        x1: Math.max(...group.lines.map(line => line.bbox.x1)),
        y1: Math.max(...group.lines.map(line => line.bbox.y1))
      }
    };
  });
}

module.exports = { collectRegions, joinLinesForTranslation };
