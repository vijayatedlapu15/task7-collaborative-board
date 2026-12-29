export const WORLD_WIDTH = 1600;
export const WORLD_HEIGHT = 1000;

export function screenToWorld(sx, sy, camera) {
  return {
    x: (sx - camera.panX) / camera.zoom,
    y: (sy - camera.panY) / camera.zoom,
  };
}

export function worldToScreen(wx, wy, camera) {
  return {
    x: wx * camera.zoom + camera.panX,
    y: wy * camera.zoom + camera.panY,
  };
}

export function getObjectBounds(obj) {
  const { type, props } = obj;
  if (type === 'rect') {
    return { x: props.x, y: props.y, w: props.w, h: props.h };
  }
  if (type === 'circle') {
    return {
      x: props.x - props.r,
      y: props.y - props.r,
      w: props.r * 2,
      h: props.r * 2,
    };
  }
  if (type === 'text') {
    const lines = String(props.text || '').split('\n');
    const maxLen = Math.max(...lines.map((l) => l.length), 1);
    const estWidth = Math.max(40, maxLen * props.fontSize * 0.58);
    const estHeight = Math.max(props.fontSize * 1.25, lines.length * props.fontSize * 1.25);
    return {
      x: props.x,
      y: props.y,
      w: estWidth,
      h: estHeight,
    };
  }
  if (type === 'stroke') {
    const ox = props.offsetX || 0;
    const oy = props.offsetY || 0;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const p of props.points || []) {
      if (p.x + ox < minX) minX = p.x + ox;
      if (p.y + oy < minY) minY = p.y + oy;
      if (p.x + ox > maxX) maxX = p.x + ox;
      if (p.y + oy > maxY) maxY = p.y + oy;
    }
    if (!Number.isFinite(minX)) return { x: 0, y: 0, w: 0, h: 0 };
    const pad = Math.max(6, (props.strokeWidth || 2) * 1.5);
    return {
      x: minX - pad,
      y: minY - pad,
      w: Math.max(12, maxX - minX + pad * 2),
      h: Math.max(12, maxY - minY + pad * 2),
    };
  }
  return { x: 0, y: 0, w: 0, h: 0 };
}

function pointToSegmentDistance(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - ax, py - ay);
  let t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

export function hitTestObject(obj, wx, wy, tolerance = 8) {
  const { type, props } = obj;
  if (type === 'rect') {
    const { x, y, w, h } = props;
    return (
      wx >= x - tolerance &&
      wx <= x + w + tolerance &&
      wy >= y - tolerance &&
      wy <= y + h + tolerance
    );
  }
  if (type === 'circle') {
    const dist = Math.hypot(wx - props.x, wy - props.y);
    return dist <= props.r + tolerance;
  }
  if (type === 'text') {
    const b = getObjectBounds(obj);
    return (
      wx >= b.x - tolerance &&
      wx <= b.x + b.w + tolerance &&
      wy >= b.y - tolerance &&
      wy <= b.y + b.h + tolerance
    );
  }
  if (type === 'stroke') {
    const ox = props.offsetX || 0;
    const oy = props.offsetY || 0;
    const pts = props.points || [];
    const hitDist = Math.max(tolerance, (props.strokeWidth || 2) + 5);
    for (let i = 1; i < pts.length; i += 1) {
      const d = pointToSegmentDistance(
        wx,
        wy,
        pts[i - 1].x + ox,
        pts[i - 1].y + oy,
        pts[i].x + ox,
        pts[i].y + oy,
      );
      if (d <= hitDist) return true;
    }
    return false;
  }
  return false;
}

export function findTopObjectAt(objects, wx, wy, tolerance = 8) {
  for (let i = objects.length - 1; i >= 0; i -= 1) {
    if (hitTestObject(objects[i], wx, wy, tolerance)) {
      return objects[i];
    }
  }
  return null;
}

export function getResizeHandleAt(obj, wx, wy, handleRadius = 10) {
  if (!obj || (obj.type !== 'rect' && obj.type !== 'circle')) return null;
  const b = getObjectBounds(obj);
  const corners = [
    { name: 'nw', x: b.x, y: b.y },
    { name: 'ne', x: b.x + b.w, y: b.y },
    { name: 'sw', x: b.x, y: b.y + b.h },
    { name: 'se', x: b.x + b.w, y: b.y + b.h },
  ];
  for (const c of corners) {
    if (Math.hypot(wx - c.x, wy - c.y) <= handleRadius) {
      return c.name;
    }
  }
  return null;
}

export function simplifyStrokePoints(points, minDist = 2.5, maxPoints = 1200) {
  if (points.length <= 2) return points;
  const kept = [points[0]];
  for (let i = 1; i < points.length - 1; i += 1) {
    const last = kept[kept.length - 1];
    if (Math.hypot(points[i].x - last.x, points[i].y - last.y) >= minDist) {
      kept.push(points[i]);
    }
  }
  kept.push(points[points.length - 1]);

  if (kept.length <= maxPoints) {
    return kept.map((p) => ({
      x: Math.round(p.x * 10) / 10,
      y: Math.round(p.y * 10) / 10,
    }));
  }

  // Uniform downsample to stay safely inside backend limit
  const sampled = [];
  const step = (kept.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i += 1) {
    const idx = Math.round(i * step);
    const p = kept[Math.min(idx, kept.length - 1)];
    sampled.push({
      x: Math.round(p.x * 10) / 10,
      y: Math.round(p.y * 10) / 10,
    });
  }
  return sampled;
}

export function drawObject(ctx, obj, { isPreview = false } = {}) {
  const { type, props } = obj;
  ctx.save();
  if (isPreview) ctx.globalAlpha = 0.72;

  if (type === 'rect') {
    ctx.beginPath();
    ctx.rect(props.x, props.y, props.w, props.h);
    if (props.fill && props.fill !== 'transparent') {
      ctx.fillStyle = props.fill;
      ctx.fill();
    }
    ctx.strokeStyle = props.stroke || '#0f172a';
    ctx.lineWidth = props.strokeWidth || 2;
    ctx.lineJoin = 'round';
    ctx.stroke();
  } else if (type === 'circle') {
    ctx.beginPath();
    ctx.arc(props.x, props.y, Math.max(1, props.r), 0, Math.PI * 2);
    if (props.fill && props.fill !== 'transparent') {
      ctx.fillStyle = props.fill;
      ctx.fill();
    }
    ctx.strokeStyle = props.stroke || '#0f172a';
    ctx.lineWidth = props.strokeWidth || 2;
    ctx.stroke();
  } else if (type === 'text') {
    const fontSize = props.fontSize || 20;
    ctx.font = `500 ${fontSize}px Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
    ctx.fillStyle = props.fill || '#0f172a';
    ctx.textBaseline = 'top';
    const lines = String(props.text || '').split('\n');
    lines.forEach((line, i) => {
      ctx.fillText(line, props.x, props.y + i * fontSize * 1.25);
    });
  } else if (type === 'stroke') {
    const pts = props.points || [];
    if (pts.length >= 2) {
      const ox = props.offsetX || 0;
      const oy = props.offsetY || 0;
      ctx.beginPath();
      ctx.moveTo(pts[0].x + ox, pts[0].y + oy);
      for (let i = 1; i < pts.length; i += 1) {
        ctx.lineTo(pts[i].x + ox, pts[i].y + oy);
      }
      ctx.strokeStyle = props.stroke || '#0f172a';
      ctx.lineWidth = props.strokeWidth || 2;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.stroke();
    }
  }
  ctx.restore();
}

export function drawSelectionBox(ctx, obj, zoom) {
  const b = getObjectBounds(obj);
  const pad = 4 / zoom;
  ctx.save();
  ctx.strokeStyle = '#2563eb';
  ctx.lineWidth = 1.5 / zoom;
  ctx.setLineDash([5 / zoom, 4 / zoom]);
  ctx.strokeRect(b.x - pad, b.y - pad, b.w + pad * 2, b.h + pad * 2);
  ctx.setLineDash([]);

  if (obj.type === 'rect' || obj.type === 'circle') {
    const size = 8 / zoom;
    const corners = [
      [b.x, b.y],
      [b.x + b.w, b.y],
      [b.x, b.y + b.h],
      [b.x + b.w, b.y + b.h],
    ];
    for (const [cx, cy] of corners) {
      ctx.fillStyle = '#ffffff';
      ctx.strokeStyle = '#2563eb';
      ctx.lineWidth = 1.5 / zoom;
      ctx.fillRect(cx - size / 2, cy - size / 2, size, size);
      ctx.strokeRect(cx - size / 2, cy - size / 2, size, size);
    }
  }
  ctx.restore();
}

export function exportObjectsAsJpeg(objects, filename = 'board.jpg') {
  let minX = 0;
  let minY = 0;
  let maxX = WORLD_WIDTH;
  let maxY = WORLD_HEIGHT;

  if (objects.length > 0) {
    minX = Infinity;
    minY = Infinity;
    maxX = -Infinity;
    maxY = -Infinity;
    for (const obj of objects) {
      const b = getObjectBounds(obj);
      minX = Math.min(minX, b.x);
      minY = Math.min(minY, b.y);
      maxX = Math.max(maxX, b.x + b.w);
      maxY = Math.max(maxY, b.y + b.h);
    }
    const pad = 48;
    minX -= pad;
    minY -= pad;
    maxX += pad;
    maxY += pad;
  }

  const width = Math.max(600, Math.min(3200, Math.ceil(maxX - minX)));
  const height = Math.max(400, Math.min(2400, Math.ceil(maxY - minY)));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);

  ctx.save();
  ctx.translate(-minX, -minY);
  for (const obj of objects) {
    drawObject(ctx, obj);
  }
  ctx.restore();

  const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
  const link = document.createElement('a');
  link.href = dataUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}
