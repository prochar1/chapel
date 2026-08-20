/*
 * Skládačka kaple – jedna samostatná React komponenta.
 * Veškerá logika (řezání dílků, vykreslování, ovládání) je uvnitř této komponenty,
 * včetně načítání obrázků a herního enginu. Žádné nastavování zvenčí.
 */
import { useEffect, useRef, useState } from "react";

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
  silhouette: HTMLCanvasElement; // bílá silueta dílku (pro obrys kopírující alfa)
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
const COLS = 4; // počet sloupců
const ROWS = 4; // počet řádků  (COLS * ROWS = počet dílků)
const JITTER = 0.4; // nepravidelnost dílků (0 = pravidelná mřížka)
const ALPHA_THRESHOLD = 10; // práh průhlednosti
const TIME_LIMIT = 90; // časový limit hry (s)
const SHOW_GRID = false; // zobrazit bílou mřížku slotů (true = ano, false = ne)

interface MaskEnv {
  mask: Uint8Array;
  canvasW: number;
  canvasH: number;
  bbox: BBox;
}

function buildMask(img: HTMLImageElement, threshold: number): MaskEnv | null {
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(img, 0, 0);

  const data = ctx.getImageData(0, 0, w, h).data;
  const mask = new Uint8Array(w * h);

  let minX = w,
    minY = h,
    maxX = -1,
    maxY = -1;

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
    for (let i = 1; i < count; i++)
      cuts.push(Math.round(start + (length * i) / count));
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

function randomizeCuts(cuts: number[], minGap: number): number[] {
  const res = [...cuts];
  for (let i = 1; i < res.length - 1; i++) {
    // Náhodný posun, ale s dodržením minimální velikosti buňky (minGap).
    const left = res[i - 1];
    const right = cuts[i + 1];
    const low = left + minGap;
    const high = right - minGap;
    if (high <= low) {
      res[i] = (left + right) / 2;
      continue;
    }
    res[i] = low + Math.random() * (high - low);
  }
  return res;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Nelze načíst obrázek " + src));
    img.src = src;
  });
}

function makeSilhouette(canvas: HTMLCanvasElement): HTMLCanvasElement {
  const s = document.createElement("canvas");
  s.width = canvas.width;
  s.height = canvas.height;
  const g = s.getContext("2d")!;
  g.drawImage(canvas, 0, 0);
  g.globalCompositeOperation = "source-in";
  g.fillStyle = "#ffffff";
  g.fillRect(0, 0, s.width, s.height);
  return s;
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

  // Minimální velikost buňky, aby nevznikaly titěrné dílky.
  const minCellX = (bbox.width / COLS) * 0.7;
  const minCellY = (bbox.height / ROWS) * 0.7;
  const xCuts = randomizeCuts(
    getWeightedCuts(env, bbox.x, bbox.width, true, COLS),
    minCellX,
  );
  const yCuts = randomizeCuts(
    getWeightedCuts(env, bbox.y, bbox.height, false, ROWS),
    minCellY,
  );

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
        // Náhodný posun vnitřních rohů – nový nepravidelný tvar při každém načtení.
        x += (Math.random() - 0.5) * cellW * jitter;
        y += (Math.random() - 0.5) * cellH * jitter;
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
      const canvas = document.createElement("canvas");
      canvas.width = maxX - minX + pad * 2;
      canvas.height = maxY - minY + pad * 2;
      const ctx = canvas.getContext("2d")!;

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
        silhouette: makeSilhouette(canvas),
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
  private imgW = 0;
  private imgH = 0;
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
  private locked = false;

  private onPointerDown = (e: PointerEvent): void => {
    if (this.won || this.locked) return;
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
        .getContext("2d", { willReadFrequently: true })!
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
    this.ctx = canvas.getContext("2d")!;
    this.bbox = data.bbox;
    this.slices = data.slices;
    this.imgW = data.imageWidth;
    this.imgH = data.imageHeight;
    this.bg = bgImage;
    this.onWin = onWin;

    canvas.style.touchAction = "none";

    canvas.addEventListener("pointerdown", this.onPointerDown);
    window.addEventListener("pointermove", this.onPointerMove);
    window.addEventListener("pointerup", this.onPointerUp);
    window.addEventListener("pointercancel", this.onPointerUp);
    window.addEventListener("resize", this.onResize);
  }

  destroy(): void {
    this.canvas.removeEventListener("pointerdown", this.onPointerDown);
    window.removeEventListener("pointermove", this.onPointerMove);
    window.removeEventListener("pointerup", this.onPointerUp);
    window.removeEventListener("pointercancel", this.onPointerUp);
    window.removeEventListener("resize", this.onResize);
  }

  layout(): void {
    this.vw = window.innerWidth;
    this.vh = window.innerHeight;
    this.dpr = window.devicePixelRatio || 1;

    this.canvas.width = Math.round(this.vw * this.dpr);
    this.canvas.height = Math.round(this.vh * this.dpr);

    // Celá fotka (1920×1081) se roztáhne přes celý viewport (cover);
    // kaple v ní zůstane na svém přirozeném místě a velikosti.
    this.scale = Math.max(0.02, this.vw / this.imgW, this.vh / this.imgH);
    this.boardLeft = (this.vw - this.imgW * this.scale) / 2;
    this.boardTop = (this.vh - this.imgH * this.scale) / 2;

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
    const c = document.createElement("canvas");
    c.width = this.canvas.width;
    c.height = this.canvas.height;
    const g = c.getContext("2d")!;
    g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    g.clearRect(0, 0, this.vw, this.vh);

    // Pracovní deska (bbox) dostane jemnou výplň.
    const bx = this.boardLeft + this.bbox.x * this.scale;
    const by = this.boardTop + this.bbox.y * this.scale;
    const bw = this.bbox.width * this.scale;
    const bh = this.bbox.height * this.scale;
    g.fillStyle = "rgba(16, 18, 22, 0.62)";
    g.fillRect(bx, by, bw, bh);

    // Bílá mřížka slotů – konfigurovatelně (SHOW_GRID).
    if (SHOW_GRID) {
      g.strokeStyle = "rgba(255, 255, 255, 0.3)";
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
    }

    this.gridCanvas = c;
  }

  scatter(): void {
    this.pieces = [];
    this.placedCount = 0;
    this.zTop = 0;

    const pad = 10;
    const gap = 6;
    const margin = 24;

    // Zóna kaple (herní plocha) – sem dílky nechceme.
    const zx0 = this.boardLeft + this.bbox.x * this.scale - margin;
    const zy0 = this.boardTop + this.bbox.y * this.scale - margin;
    const zx1 =
      this.boardLeft + (this.bbox.x + this.bbox.width) * this.scale + margin;
    const zy1 =
      this.boardTop + (this.bbox.y + this.bbox.height) * this.scale + margin;

    const occupied: { x: number; y: number; w: number; h: number }[] = [];
    const shuffled = [...this.slices].sort(() => Math.random() - 0.5);

    for (const s of shuffled) {
      const w = s.w * this.scale;
      const h = s.h * this.scale;

      let sx = pad;
      let sy = pad;
      let settled = false;

      for (let attempt = 0; attempt < 80 && !settled; attempt++) {
        const x = pad + Math.random() * Math.max(1, this.vw - w - pad * 2);
        const y = pad + Math.random() * Math.max(1, this.vh - h - pad * 2);

        // Ne do zóny kaple.
        if (!(x + w < zx0 || x > zx1 || y + h < zy0 || y > zy1)) continue;

        // Nepřekrývat ostatní dílky.
        let clash = false;
        for (const q of occupied) {
          if (
            !(
              x + w + gap < q.x ||
              x > q.x + q.w + gap ||
              y + h + gap < q.y ||
              y > q.y + q.h + gap
            )
          ) {
            clash = true;
            break;
          }
        }
        if (clash) continue;

        sx = x;
        sy = y;
        settled = true;
      }

      if (!settled) {
        // Záchrana: náhodně, ale mimo zónu kaple (posun nad/pod ni).
        sx = pad + Math.random() * Math.max(1, this.vw - w - pad * 2);
        sy = pad + Math.random() * Math.max(1, this.vh - h - pad * 2);
        if (!(sx + w < zx0 || sx > zx1 || sy + h < zy0 || sy > zy1)) {
          sy = zy0 - h - pad > pad ? zy0 - h - pad : zy1 + pad;
        }
      }

      sx = Math.min(this.vw - w - 4, Math.max(4, sx));
      sy = Math.min(this.vh - h - 4, Math.max(4, sy));

      occupied.push({ x: sx, y: sy, w, h });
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

  lock(): void {
    this.locked = true;
    this.dragging = null;
    this.render();
  }

  reset(): void {
    this.won = false;
    this.locked = false;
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
    const order = [...this.pieces].sort((a, b) => {
      // Umístěné dílky jdou vždy dolů, neumístěné nad ně; mezi neumístěnými podle z.
      if (a.placed !== b.placed) return a.placed ? -1 : 1;
      return a.z - b.z;
    });
    for (const p of order) {
      const s = p.slice;
      const w = s.w * this.scale;
      const h = s.h * this.scale;

      // Bílý obrys jen u neumístěných dílků; kopíruje alfa kanál, ne bounding box.
      if (!p.placed) {
        const o = 3.5; // tloušťka obrysu v obrazovkových px
        const d = o * 0.7071;
        const offs: [number, number][] = [
          [o, 0],
          [-o, 0],
          [0, o],
          [0, -o],
          [d, d],
          [d, -d],
          [-d, d],
          [-d, -d],
        ];
        for (const [dx, dy] of offs) {
          ctx.drawImage(s.silhouette, p.sx + dx, p.sy + dy, w, h);
        }
      }
      ctx.drawImage(s.canvas, p.sx, p.sy, w, h);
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
  const [error, setError] = useState("");
  const [won, setWon] = useState(false);
  const [failed, setFailed] = useState(false);
  const [timeLeft, setTimeLeft] = useState(TIME_LIMIT);

  useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        const base = import.meta.env.BASE_URL;
        const [chapel, bg] = await Promise.all([
          loadImage(base + "chapel.png"),
          loadImage(base + "bg.png"),
        ]);

        const data = buildSlices(chapel);
        if (!data) {
          setError("Obrázek nemá neprůhledné pixely.");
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
        if (!cancelled)
          setError(String(err instanceof Error ? err.message : err));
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

  // Odpočet času. Po vypršení se hra zamkne.
  useEffect(() => {
    if (!ready || won || failed) return;
    if (timeLeft <= 0) {
      setFailed(true);
      gameRef.current?.lock();
      return;
    }
    const id = window.setTimeout(() => setTimeLeft((s) => s - 1), 1000);
    return () => window.clearTimeout(id);
  }, [ready, won, failed, timeLeft]);

  const restart = () => {
    gameRef.current?.reset();
    setWon(false);
    setFailed(false);
    setTimeLeft(TIME_LIMIT);
  };

  return (
    <div className="fixed inset-0 select-none overflow-hidden bg-zinc-950 text-zinc-100">
      <canvas
        ref={canvasRef}
        className="absolute inset-0 block h-full w-full cursor-grab touch-none active:cursor-grabbing"
      />
      {ready && !won && !failed && (
        <div className="pointer-events-none absolute inset-x-0 top-4 z-10 flex justify-center">
          <div
            className={`rounded-full bg-black/50 px-4 py-1.5 text-xl font-bold tabular-nums ${
              timeLeft <= 10 ? 'text-red-400' : 'text-white'
            }`}
          >
            {timeLeft}
          </div>
        </div>
      )}
      {failed && (
        <div className="absolute inset-0 z-20 flex items-center justify-center bg-black/60">
          <button
            type="button"
            aria-label="Hrát znovu"
            onClick={restart}
            className="flex h-16 w-16 cursor-pointer items-center justify-center rounded-full bg-black/60 text-white shadow-lg transition hover:bg-black/80 active:scale-95"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="28"
              height="28"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
              <path d="M3 3v5h5" />
            </svg>
          </button>
        </div>
      )}
      {!ready && !error && (
        <div className="absolute inset-0 z-10 grid place-items-center bg-black/50">
          <div className="h-10 w-10 animate-spin rounded-full border-4 border-zinc-600 border-t-white" />
        </div>
      )}
      {error && (
        <div className="absolute inset-0 z-10 grid place-items-center bg-black/50 text-lg">
          {error}
        </div>
      )}
      {won && (
        <div className="absolute inset-0 z-20" onClick={restart}>
          <img
            className="h-full w-full object-cover"
            src={import.meta.env.BASE_URL + "chapel_full.png"}
            alt=""
          />
          <button
            type="button"
            aria-label="Hrát znovu"
            onClick={(e) => {
              e.stopPropagation();
              restart();
            }}
            className="absolute bottom-6 left-6 flex h-14 w-14 cursor-pointer items-center justify-center rounded-full bg-black/60 text-white shadow-lg transition active:scale-95"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="24"
              height="24"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
              <path d="M3 3v5h5" />
            </svg>
          </button>
        </div>
      )}
    </div>
  );
}
