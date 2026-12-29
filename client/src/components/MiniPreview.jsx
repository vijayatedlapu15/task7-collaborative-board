import { useEffect, useRef } from 'react';
import { drawObject, getObjectBounds, WORLD_HEIGHT, WORLD_WIDTH } from '../canvasMath.js';

export function MiniPreview({ objects, width = 260, height = 144 }) {
  const canvasRef = useRef(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);

    if (!objects || objects.length === 0) {
      ctx.fillStyle = '#e2e8f0';
      for (let x = 16; x < width; x += 20) {
        for (let y = 16; y < height; y += 20) {
          ctx.fillRect(x, y, 2, 2);
        }
      }
      return;
    }

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const obj of objects) {
      const b = getObjectBounds(obj);
      minX = Math.min(minX, b.x);
      minY = Math.min(minY, b.y);
      maxX = Math.max(maxX, b.x + b.w);
      maxY = Math.max(maxY, b.y + b.h);
    }

    if (!Number.isFinite(minX)) {
      minX = 0;
      minY = 0;
      maxX = WORLD_WIDTH;
      maxY = WORLD_HEIGHT;
    }

    const pad = 28;
    const bw = Math.max(120, maxX - minX + pad * 2);
    const bh = Math.max(80, maxY - minY + pad * 2);
    const scale = Math.min(width / bw, height / bh);
    const ox = (width - bw * scale) / 2 - (minX - pad) * scale;
    const oy = (height - bh * scale) / 2 - (minY - pad) * scale;

    ctx.save();
    ctx.translate(ox, oy);
    ctx.scale(scale, scale);
    for (const obj of objects) {
      drawObject(ctx, obj);
    }
    ctx.restore();
  }, [objects, width, height]);

  return (
    <canvas
      ref={canvasRef}
      style={{ width: `${width}px`, height: `${height}px`, display: 'block' }}
      aria-hidden="true"
    />
  );
}
