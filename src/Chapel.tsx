/*
 * Skládačka kaple – jedna samostatná React komponenta.
 * Veškerá logika (řezání dílků, vykreslování, ovládání) je uvnitř této komponenty,
 * včetně načítání obrázků a herního enginu. Žádné nastavování zvenčí.
 */
import { useEffect, useRef, useState } from 'react';

interface Point {
  x: number;
  y: number;
}

interface BBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface Slice {
  id: number;
  polygon: Point[];
  canvas: HTMLCanvasElement;
  ox: number; // pozice canvasu dílku v souřadnicích obrázku
  oy: number;
  w: number;
  h: number;
}

interface PuzzleData {
  imageWidth: number;
  imageHeight: number;
  bbox: BBox;
  slices: Slice[];
}

interface Piece {
  slice: Slice;
  sx: number;
  sy: number;
  placed: boolean;
  z: number;
}

// ---------- konfigurace hry ----------
const COLS = 5;              // počet sloupců
const ROWS = 4;              // počet řádků  (COLS * ROWS = počet dílků)
const JITTER = 0.4;          // nepravidelnost dílků (0 = pravidelná mřížka)
const ALPHA_THRESHOLD = 10;  // práh průhlednosti

function seededRandom(seed: number): number {
  const x = Math.sin(seed * 12.9898) * 43758.5453;
  return x - Math.floor(x);
}

interface MaskEnv {
  mask: Uint8Array;
  canvasW: number;
  canvasH: number;
  bbox: BBox;
}

function buildMask(img: HTMLImageElement, threshold: number): MaskEnv | null {
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(img, 0, 0);

  const data = ctx.getImageData(0, 0, w, h).data;
  const mask = new Uint8Array(w * h);

  let minX = w, minY = h, maxX = -1, maxY = -1;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const a = data[(y * w + x) * 4 + 3];
      if (a >= threshold) {
        mask[y * w + x] = 1;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX < 0) return null;

  return {
    mask,
    canvasW: w,
    canvasH: h,
    bbox: { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 },
  };
}

function getWeightedCuts(
  env: MaskEnv,
  start: number,
  length: number,
  vertical: boolean,
  count: number,
): number[] {
  const end = start + length - 1;
  const weights = new Float64Array(length);

  if (vertical) {
    for (let x = start; x <= end; x++) {
      let sum = 0;
      for (let y = env.bbox.y; y < env.bbox.y + env.bbox.height; y++) {
        sum += env.mask[y * env.canvasW + x];
      }
      weights[x - start] = sum;
    }
  } else {
    for (let y = start; y <= end; y++) {
      let sum = 0;
      for (let x = env.bbox.x; x < env.bbox.x + env.bbox.width; x++) {
        sum += env.mask[y * env.canvasW + x];
      }
      weights[y - start] = sum;
    }
  }

  let total = 0;
  for (const v of weights) total += v;

  const cuts: number[] = [start];

  if (total <= 0) {
    for (let i = 1; i < count; i++) cuts.push(Math.round(start + (length * i) / count));
    cuts.push(end + 1);
    return cuts;
  }

  let cumulative = 0;
  let targetIndex = 1;

  for (let i = 0; i < weights.length && targetIndex < count; i++) {
    cumulative += weights[i];
    if (cumulative >= (total * targetIndex) / count) {
      cuts.push(start + i + 1);
      targetIndex++;
    }
  }

  while (cuts.length < count) {
    cuts.push(start + Math.round((length * cuts.length) / count));
  }

  cuts.push(end + 1);
  cuts.sort((a, b) => a - b);

  const result: number[] = [cuts[0]];
  for (let i = 1; i < cuts.length; i++) {
    if (cuts[i] > result[result.length - 1]) result.push(cuts[i]);
  }

  while (result.length < count + 1) {
    const last = result[result.length - 1];
    result.splice(result.length - 1, 0, Math.max(start + 1, last - 1));
  }

  return result.slice(0, count + 1);
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Nelze načíst obrázek ' + src));
    img.src = src;
  });
}

function buildSlices(
  img: HTMLImageElement,
  opts?: { threshold?: number; jitter?: number },
): PuzzleData | null {
  const threshold = opts?.threshold ?? ALPHA_THRESHOLD;
  const jitter = opts?.jitter ?? JITTER;

  const env = buildMask(img, threshold);
  if (!env) return null;

  const { bbox } = env;

  const xCuts = getWeightedCuts(env, bbox.x, bbox.width, true, COLS);
  const yCuts = getWeightedCuts(env, bbox.y, bbox.height, false, ROWS);

  const points: Point[][] = [];
  for (let r = 0; r <= ROWS; r++) {
    points[r] = [];
    for (let c = 0; c <= COLS; c++) {
      let x = xCuts[c];
      let y = yCuts[r];

      // Vnější okraj zůstává na bboxu, vnitřní rohy se náhodně posunou.
      if (c > 0 && c < COLS && r > 0 && r < ROWS) {
        const cellW = xCuts[c + 1] - xCuts[c];
        const cellH = yCuts[r + 1] - yCuts[r];
        const seed = seededRandom(r * 100 + c * 17 + 12345);
        x += (seed - 0.5) * cellW * jitter;
        y += (seededRandom(r * 200 + c * 31 + 9876) - 0.5) * cellH * jitter;
      }

      points[r][c] = { x, y };
    }
  }

  const slices: Slice[] = [];

  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const polygon: Point[] = [
        points[r][c],
        points[r][c + 1],
        points[r + 1][c + 1],
        points[r + 1][c],
      ];

      const minX = Math.floor(Math.min(...polygon.map((p) => p.x)));
      const minY = Math.floor(Math.min(...polygon.map((p) => p.y)));
      const maxX = Math.ceil(Math.max(...polygon.map((p) => p.x)));
      const maxY = Math.ceil(Math.max(...polygon.map((p) => p.y)));

      const pad = 2;
      const canvas = document.createElement('canvas');
      canvas.width = maxX - minX + pad * 2;
      canvas.height = maxY - minY + pad * 2;
      const ctx = canvas.getContext('2d')!;

      ctx.save();
      ctx.beginPath();
      polygon.forEach((pt, i) => {
        const px = pt.x - minX + pad;
        const py = pt.y - minY + pad;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.closePath();
      ctx.clip();
      ctx.drawImage(img, -minX + pad, -minY + pad);
      ctx.restore();

      // Dílky bez viditelného obsahu vynecháme.
      const idata = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let visible = 0;
      for (let i = 3; i < idata.length; i += 4) if (idata[i] > 10) visible++;
      if (visible <= 20) continue;

      slices.push({
        id: slices.length + 1,
        polygon,
        canvas,
        ox: minX - pad,
        oy: minY - pad,
        w: canvas.width,
        h: canvas.height,
      });
    }
  }

  return {
    imageWidth: img.naturalWidth,
    imageHeight: img.naturalHeight,
    bbox,
    slices,
  };
}

class GameEngine {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private bbox: BBox;
  private slices: Slice[];
  private bg: HTMLImageElement;
  private onWin?: () => void;

  private vw = 0;
  private vh = 0;
  private dpr = 1;
  private scale = 1;
  private boardLeft = 0;
  private boardTop = 0;
  private gridCanvas: HTMLCanvasElement | null = null;
  private geometry: { vw: number; vh: number } | null = null;

  private pieces: Piece[] = [];
  private placedCount = 0;
  private zTop = 0;
  private dragging: Piece | null = null;
  private dragOffX = 0;
  private dragOffY = 0;
  private won = false;

  private onPointerDown = (e: PointerEvent): void => {
    if (this.won) return;
    e.preventDefault();
    const { x, y } = this.pointerPos(e);

    const sorted = [...this.pieces]
      .filter((p) => !p.placed)
      .sort((a, b) => b.z - a.z);

    for (const p of sorted) {
      const w = p.slice.w * this.scale;
      const h = p.slice.h * this.scale;
      if (x < p.sx || x > p.sx + w || y < p.sy || y > p.sy + h) continue;

      // Úchop jen za viditelnou část dílku.
      const lx = Math.floor((x - p.sx) / this.scale);
      const ly = Math.floor((y - p.sy) / this.scale);
      if (lx < 0 || ly < 0 || lx >= p.slice.w || ly >= p.slice.h) continue;
      const alpha = p.slice.canvas
        .getContext('2d', { willReadFrequently: true })!
        .getImageData(lx, ly, 1, 1).data[3];
      if (alpha <= 10) continue;

      this.dragging = p;
      this.dragOffX = x - p.sx;
      this.dragOffY = y - p.sy;
      p.z = ++this.zTop;
      if (this.canvas.setPointerCapture) {
        try {
          this.canvas.setPointerCapture(e.pointerId);
        } catch {
          /* ignore */
        }
      }
      break;
    }
  };

  private onPointerMove = (e: PointerEvent): void => {
    const p = this.dragging;
    if (!p) return;
    const { x, y } = this.pointerPos(e);
    p.sx = x - this.dragOffX;
    p.sy = y - this.dragOffY;
    this.render();
  };

  private onPointerUp = (): void => {
    this.stopDragging();
  };

  private onResize = (): void => {
    this.layout();
    this.render();
  };

  constructor(
    canvas: HTMLCanvasElement,
    data: PuzzleData,
    bgImage: HTMLImageElement,
    onWin?: () => void,
  ) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d')!;
    this.bbox = data.bbox;
    this.slices = data.slices;
    this.bg = bgImage;
    this.onWin = onWin;

    canvas.style.touchAction = 'none';

    canvas.addEventListener('pointerdown', this.onPointerDown);
    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp);
    window.addEventListener('pointercancel', this.onPointerUp);
    window.addEventListener('resize', this.onResize);
  }

  destroy(): void {
    this.canvas.removeEventListener('pointerdown', this.onPointerDown);
    window.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('pointerup', this.onPointerUp);
    window.removeEventListener('pointercancel', this.onPointerUp);
    window.removeEventListener('resize', this.onResize);
  }

  layout(): void {
    this.vw = window.innerWidth;
    this.vh = window.innerHeight;
    this.dpr = window.devicePixelRatio || 1;

    this.canvas.width = Math.round(this.vw * this.dpr);
    this.canvas.height = Math.round(this.vh * this.dpr);

    const maxW = this.vw * 0.76;
    const maxH = this.vh * 0.74;
    this.scale = Math.max(0.02, Math.min(maxW / this.bbox.width, maxH / this.bbox.height));
    // bbox nemusí začínat v (0,0); korigujeme, ať je kaple přesně uprostřed.
    this.boardLeft = (this.vw - this.bbox.width * this.scale) / 2 - this.bbox.x * this.scale;
    this.boardTop = (this.vh - this.bbox.height * this.scale) / 2 - this.bbox.y * this.scale;

    const prev = this.geometry;
    for (const p of this.pieces) {
      if (p.placed) {
        const home = this.homeXY(p.slice);
        p.sx = home.x;
        p.sy = home.y;
      } else if (prev) {
        p.sx = (p.sx / prev.vw) * this.vw;
        p.sy = (p.sy / prev.vh) * this.vh;
      }
    }
    this.geometry = { vw: this.vw, vh: this.vh };

    this.buildGridCanvas();
  }

  private homeXY(slice: Slice): Point {
    return {
      x: this.boardLeft + slice.ox * this.scale,
      y: this.boardTop + slice.oy * this.scale,
    };
  }

  private buildGridCanvas(): void {
    const c = document.createElement('canvas');
    c.width = this.canvas.width;
    c.height = this.canvas.height;
    const g = c.getContext('2d')!;
    g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    g.clearRect(0, 0, this.vw, this.vh);

    // Pracovní deska (bbox) dostane jemnou výplň.
    const bx = this.boardLeft + this.bbox.x * this.scale;
    const by = this.boardTop + this.bbox.y * this.scale;
    const bw = this.bbox.width * this.scale;
    const bh = this.bbox.height * this.scale;
    g.fillStyle = 'rgba(16, 18, 22, 0.62)';
    g.fillRect(bx, by, bw, bh);

    // Obrysy slotů (mřížka prosvítá dírou v bg.png).
    g.strokeStyle = 'rgba(255, 255, 255, 0.3)';
    g.lineWidth = 1;
    for (const s of this.slices) {
      g.beginPath();
      s.polygon.forEach((pt, i) => {
        const x = this.boardLeft + pt.x * this.scale;
        const y = this.boardTop + pt.y * this.scale;
        if (i === 0) g.moveTo(x, y);
        else g.lineTo(x, y);
      });
      g.closePath();
      g.stroke();
    }

    this.gridCanvas = c;
  }

  scatter(): void {
    this.pieces = [];
    this.placedCount = 0;
    this.zTop = 0;

    const bx0 = this.boardLeft + this.bbox.x * this.scale;
    const by0 = this.boardTop + this.bbox.y * this.scale;
    const bx1 = bx0 + this.bbox.width * this.scale;
    const by1 = by0 + this.bbox.height * this.scale;

    const m = Math.min(this.vw, this.vh);
    for (const s of this.slices) {
      let sx = 0;
      let sy = 0;
      for (let t = 0; t < 40; t++) {
        const angle = Math.random() * Math.PI * 2;
        const ring = 0.55 * m * (0.8 + Math.random() * 1.0);
        const px = this.vw / 2 + Math.cos(angle) * ring;
        const py = this.vh / 2 + Math.sin(angle) * ring;
        if (!(px > bx0 - 80 && px < bx1 + 80 && py > by0 - 80 && py < by1 + 80)) {
          sx = px;
          sy = py;
          break;
        }
        sx = px;
        sy = py;
      }

      const w = s.w * this.scale;
      const h = s.h * this.scale;
      sx = Math.min(this.vw - w - 2, Math.max(2, sx));
      sy = Math.min(this.vh - h - 2, Math.max(2, sy));

      this.pieces.push({ slice: s, sx, sy, placed: false, z: ++this.zTop });
    }
  }

  private pointerPos(e: PointerEvent): Point {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  private stopDragging(): void {
    const p = this.dragging;
    if (!p) return;
    this.dragging = null;

    const s = p.slice;
    const home = this.homeXY(s);
    const pw = s.w * this.scale;
    const ph = s.h * this.scale;

    const cx = p.sx + pw / 2;
    const cy = p.sy + ph / 2;
    const hx = home.x + pw / 2;
    const hy = home.y + ph / 2;
    const tolX = (this.bbox.width / COLS) * this.scale * 0.5;
    const tolY = (this.bbox.height / ROWS) * this.scale * 0.5;

    if (Math.abs(cx - hx) < tolX && Math.abs(cy - hy) < tolY) {
      p.sx = home.x;
      p.sy = home.y;
      p.placed = true;
      this.placedCount++;
      this.render();

      if (this.placedCount === this.slices.length) {
        this.won = true;
        if (this.onWin) this.onWin();
      }
      return;
    }

    this.render();
  }

  reset(): void {
    this.won = false;
    this.layout();
    this.scatter();
    this.render();
  }

  render(): void {
    const ctx = this.ctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.vw, this.vh);

    // 1) deska a mřížka (pod bg.png)
    if (this.gridCanvas) ctx.drawImage(this.gridCanvas, 0, 0, this.vw, this.vh);

    // 2) bg.png – rám s dírou ve tvaru kaple
    ctx.drawImage(
      this.bg,
      this.boardLeft,
      this.boardTop,
      this.bg.naturalWidth * this.scale,
      this.bg.naturalHeight * this.scale,
    );

    // 3) dílky navrchu
    const order = [...this.pieces].sort((a, b) => a.z - b.z);
    for (const p of order) {
      const s = p.slice;
      const w = s.w * this.scale;
      const h = s.h * this.scale;

      ctx.save();
      if (p === this.dragging) {
        ctx.shadowColor = 'rgba(255,255,255,0.3)';
        ctx.shadowBlur = 16;
        ctx.shadowOffsetY = 6;
      } else if (!p.placed) {
        ctx.shadowColor = 'rgba(0,0,0,0.45)';
        ctx.shadowBlur = 10;
        ctx.shadowOffsetY = 4;
      }
      ctx.drawImage(s.canvas, p.sx, p.sy, w, h);
      ctx.restore();
    }
  }
}

/*
 * Samostatná komponenta hry. Načte obrázky, rozřeže kapli na dílky
 * a spustí herní engine. Nevyžaduje žádné props ani vnější nastavení.
 */
export default function Chapel() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const gameRef = useRef<GameEngine | null>(null);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const [won, setWon] = useState(false);

  useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        const base = import.meta.env.BASE_URL;
        const [chapel, bg] = await Promise.all([
          loadImage(base + 'chapel.png'),
          loadImage(base + 'bg.png'),
        ]);

        const data = buildSlices(chapel);
        if (!data) {
          setError('Obrázek nemá neprůhledné pixely.');
          return;
        }

        const canvas = canvasRef.current;
        if (cancelled || !canvas) return;

        const game = new GameEngine(canvas, data, bg, () => setWon(true));
        gameRef.current = game;
        game.layout();
        game.scatter();
        game.render();
        setReady(true);
      } catch (err) {
        if (!cancelled) setError(String(err instanceof Error ? err.message : err));
      }
    })();

    return () => {
      cancelled = true;
      if (gameRef.current) {
        gameRef.current.destroy();
        gameRef.current = null;
      }
    };
  }, []);

  const restart = () => {
    gameRef.current?.reset();
    setWon(false);
  };

  return (
    <div className="app">
      <canvas ref={canvasRef} className="stage" />
      {!ready && !error && <div className="loading">Načítám…</div>}
      {error && <div className="loading">{error}</div>}
      {won && (
        <div className="overlay" onClick={restart}>
          <img
            className="win"
            src={import.meta.env.BASE_URL + 'chapel_full.png'}
            alt="Hotová kaple"
          />
          <button className="again" onClick={restart}>
            Hrát znovu
          </button>
        </div>
      )}
    </div>
  );
}