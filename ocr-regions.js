function collectRegions(data, scale = 1, maxRegions = 12) {
  const lines = (data.blocks || [])
    .flatMap(block => block.paragraphs || [])
    .flatMap(paragraph => paragraph.lines || [])
    .filter(line => line.text?.trim() && line.bbox && Number.isFinite(line.bbox.x0) && /[\p{L}\p{N}]/u.test(line.text))
    .map(line => ({
      text: line.text.trim(),
      bbox: {
        x0: line.bbox.x0 / scale, y0: line.bbox.y0 / scale,
        x1: line.bbox.x1 / scale, y1: line.bbox.y1 / scale
      }
    }))
    .sort((a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0);
  const groups = [];
  for (const line of lines) {
    const previous = groups.at(-1);
    const last = previous?.lines.at(-1);
    const height = line.bbox.y1 - line.bbox.y0;
    const gap = last ? line.bbox.y0 - last.bbox.y1 : Infinity;
    const aligned = last && Math.abs(line.bbox.x0 - last.bbox.x0) <= Math.max(28, height * 2);
    if (last && aligned && gap >= -height * .3 && gap <= Math.max(6, height * .45)) previous.lines.push(line);
    else groups.push({ lines: [line] });
  }
  while (groups.length > maxRegions) {
    let index = 0, smallestGap = Infinity;
    for (let i = 0; i < groups.length - 1; i++) {
      const left = groups[i].lines.at(-1).bbox;
      const right = groups[i + 1].lines[0].bbox;
      const gap = Math.max(0, right.y0 - left.y1) + Math.abs(left.x0 - right.x0) * .25;
      if (gap < smallestGap) { smallestGap = gap; index = i; }
    }
    groups[index].lines.push(...groups[index + 1].lines);
    groups.splice(index + 1, 1);
  }
  return groups.map(group => ({
    text: group.lines.map(line => line.text).join('\n'),
    bbox: {
      x0: Math.min(...group.lines.map(line => line.bbox.x0)),
      y0: Math.min(...group.lines.map(line => line.bbox.y0)),
      x1: Math.max(...group.lines.map(line => line.bbox.x1)),
      y1: Math.max(...group.lines.map(line => line.bbox.y1))
    }
  }));
}

module.exports = { collectRegions };
