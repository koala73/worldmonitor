import { geoNaturalEarth1, geoPath, type GeoPermissibleObjects } from 'd3-geo';
import { feature } from 'topojson-client';
import type { Topology, GeometryCollection } from 'topojson-specification';
import { prefersReducedMotion } from './dom';
import type { CountryWindow2026, Wrapped2026Core } from './types';

export interface StageCamera {
  lon: number;
  lat: number;
  zoom: number;
}

export interface WorldStageOptions {
  canvas: HTMLCanvasElement;
  core: Wrapped2026Core;
  topo: Topology;
}

export class WorldStage {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly core: Wrapped2026Core;
  private readonly landFeatures: GeoPermissibleObjects;
  private width = 0;
  private height = 0;
  private dpr = 1;

  private beatIndex = 0;
  private hazardDay = 364; // 0..364
  private activeAnchorId: string | null = null;
  private artemisProgress = 0.65;
  private activeWindow: CountryWindow2026 | null = null;
  private chokepointMode: 'hormuz' | 'blacksea' | 'redsea' = 'hormuz';

  private curCam: StageCamera = { lon: 15, lat: 18, zoom: 1.0 };
  private targetCam: StageCamera = { lon: 15, lat: 18, zoom: 1.0 };
  private rafId: number | null = null;
  private startMs = performance.now();
  private reduced = prefersReducedMotion();

  constructor(opts: WorldStageOptions) {
    this.canvas = opts.canvas;
    const ctx = opts.canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas2D context unavailable');
    this.ctx = ctx;
    this.core = opts.core;

    const countriesObj = opts.topo.objects['countries'] as GeometryCollection | undefined;
    if (!countriesObj) throw new Error('Missing countries object in TopoJSON');
    this.landFeatures = feature(opts.topo, countriesObj) as unknown as GeoPermissibleObjects;

    this.resize();
    this.renderFrame(performance.now());
    if (!this.reduced) {
      document.addEventListener('visibilitychange', this.handleVisibilityChange);
      if (!document.hidden) this.loop();
    }
  }

  public getLandGeo(): GeoPermissibleObjects {
    return this.landFeatures;
  }

  public resize(): void {
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.max(300, Math.round(rect.width || window.innerWidth));
    const h = Math.max(240, Math.round(rect.height || window.innerHeight));
    // Cap DPR at 2 on mobile Safari to protect GPU/memory budget
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (w === this.width && h === this.height && dpr === this.dpr) return;
    this.width = w;
    this.height = h;
    this.dpr = dpr;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.renderFrame(performance.now());
  }

  public setBeat(index: number, cam: StageCamera): void {
    this.beatIndex = index;
    this.targetCam = { ...cam };
    if (this.reduced) {
      this.curCam = { ...cam };
      this.renderFrame(performance.now());
    }
  }

  public setCamera(cam: StageCamera): void {
    this.targetCam = { ...cam };
    if (this.reduced) {
      this.curCam = { ...cam };
      this.renderFrame(performance.now());
    }
  }

  public setChokepointMode(mode: 'hormuz' | 'blacksea' | 'redsea'): void {
    this.chokepointMode = mode;
    if (mode === 'hormuz') this.setCamera({ lon: 55, lat: 26, zoom: 2.4 });
    else if (mode === 'blacksea') this.setCamera({ lon: 33, lat: 43, zoom: 2.8 });
    else this.setCamera({ lon: 39, lat: 20, zoom: 2.4 });
  }

  public setHazardDay(doy: number): void {
    this.hazardDay = Math.max(0, Math.min(364, Math.round(doy)));
    if (this.reduced) this.renderFrame(performance.now());
  }

  public setActiveAnchor(id: string | null, lat?: number, lon?: number): void {
    this.activeAnchorId = id;
    if (id && lat !== undefined && lon !== undefined) {
      this.setCamera({ lon, lat, zoom: 2.15 });
    } else if (!id) {
      this.setCamera({ lon: 12, lat: 14, zoom: 1.05 });
    }
  }

  public setArtemisProgress(t: number): void {
    this.artemisProgress = Math.max(0, Math.min(1, t));
    if (this.reduced) this.renderFrame(performance.now());
  }

  public setActiveWindow(win: CountryWindow2026): void {
    this.activeWindow = win;
    if (win.code === 'GLOBAL') {
      this.setCamera({ lon: 15, lat: 18, zoom: 1.05 });
      return;
    }
    const [x0, y0, x1, y1] = win.bbox;
    const span = Math.max(x1 - x0, y1 - y0, 2.2);
    const zoom = Math.max(1.85, Math.min(8.5, 42 / span));
    this.setCamera({ lon: win.centroid[0], lat: win.centroid[1], zoom });
  }

  public destroy(): void {
    document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private handleVisibilityChange = (): void => {
    if (this.reduced) return;
    if (document.hidden) {
      if (this.rafId !== null) {
        cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
    } else if (this.rafId === null) {
      this.loop();
    }
  };

  private loop = (): void => {
    if (document.hidden) {
      this.rafId = null;
      return;
    }
    const now = performance.now();
    // Exponential ease camera interpolation (60fps smooth)
    const k = 0.095;
    this.curCam.lon += (this.targetCam.lon - this.curCam.lon) * k;
    this.curCam.lat += (this.targetCam.lat - this.curCam.lat) * k;
    this.curCam.zoom += (this.targetCam.zoom - this.curCam.zoom) * k;
    this.renderFrame(now);
    this.rafId = requestAnimationFrame(this.loop);
  };

  private renderFrame(now: number): void {
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;
    if (!w || !h) return;

    ctx.save();
    ctx.scale(this.dpr, this.dpr);

    // Beat 8 uses orbital limb renderer instead of flat map
    if (this.beatIndex === 7) {
      this.renderOrbitalLimb(ctx, w, h, now);
      ctx.restore();
      return;
    }

    // Background fill — WorldMonitor tactical radar dark
    const bg = this.beatIndex === 1 || this.beatIndex === 2
      ? '#0b0505'
      : this.beatIndex === 4
        ? '#0a0507'
        : '#020a08';
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    // Tactical grid hairlines
    ctx.strokeStyle = this.beatIndex === 1 || this.beatIndex === 2
      ? 'rgba(239, 68, 68, 0.07)'
      : 'rgba(15, 80, 64, 0.16)';
    ctx.lineWidth = 1;
    const gridStep = w > 900 ? 64 : 44;
    ctx.beginPath();
    for (let x = gridStep; x < w; x += gridStep) {
      ctx.moveTo(x + 0.5, 0);
      ctx.lineTo(x + 0.5, h);
    }
    for (let y = gridStep; y < h; y += gridStep) {
      ctx.moveTo(0, y + 0.5);
      ctx.lineTo(w, y + 0.5);
    }
    ctx.stroke();

    // Build Natural Earth projection centered on interpolated camera
    const baseScale = Math.min(w / 5.4, h / 2.95) * this.curCam.zoom;
    const proj = geoNaturalEarth1()
      .scale(baseScale)
      .translate([w / 2, h / 2])
      .rotate([-this.curCam.lon, 0, 0]);

    // Vertical latitude shift via translate offset
    const centerPt = proj([this.curCam.lon, this.curCam.lat]);
    if (centerPt) {
      proj.translate([w / 2 + (w / 2 - centerPt[0]), h / 2 + (h / 2 - centerPt[1])]);
    }

    const path = geoPath(proj, ctx);

    // Landmass fill & crisp coastline stroke
    ctx.beginPath();
    path(this.landFeatures);
    ctx.fillStyle = this.beatIndex === 1 || this.beatIndex === 2 ? '#160c0c' : '#091f17';
    ctx.fill();
    ctx.strokeStyle = this.beatIndex === 1 || this.beatIndex === 2
      ? 'rgba(239, 68, 68, 0.28)'
      : 'rgba(45, 138, 110, 0.45)';
    ctx.lineWidth = 0.75;
    ctx.stroke();

    const pulse = this.reduced ? 0.5 : (Math.sin((now - this.startMs) * 0.0032) + 1) / 2;

    // Beat-specific telemetry overlays
    if (this.beatIndex === 0) {
      // Subtle global signal pings on major chokepoints & anchors
      this.drawChokepointRings(ctx, proj, pulse, 0.35);
    } else if (this.beatIndex === 1 || this.beatIndex === 2) {
      this.drawChokepointRings(ctx, proj, pulse, 1.0);
    } else if (this.beatIndex === 3) {
      this.drawHazardOverlay(ctx, proj, pulse);
    } else if (this.beatIndex === 4) {
      this.drawUcdpOverlay(ctx, proj, pulse);
    } else if (this.beatIndex === 5) {
      // Subtle Somalia highlight beacon on Beat 6
      const p = proj([46.2, 5.15]);
      if (p) this.drawBeacon(ctx, p[0], p[1], '#eab308', pulse, 'SOMALIA · 5.4M');
    } else if (this.beatIndex === 8 && this.activeWindow) {
      this.drawWindowOverlay(ctx, proj, this.activeWindow, pulse);
    }

    // Subtle radial vignette so overlaid narrative copy always pops with >7:1 contrast
    const vig = ctx.createRadialGradient(w * 0.55, h * 0.5, Math.min(w, h) * 0.18, w * 0.5, h * 0.5, Math.max(w, h) * 0.75);
    vig.addColorStop(0, 'rgba(2, 10, 8, 0)');
    vig.addColorStop(1, 'rgba(6, 6, 8, 0.78)');
    ctx.fillStyle = vig;
    ctx.fillRect(0, 0, w, h);

    ctx.restore();
  }

  private drawChokepointRings(
    ctx: CanvasRenderingContext2D,
    proj: ReturnType<typeof geoNaturalEarth1>,
    pulse: number,
    intensity: number,
  ): void {
    const focusNames = new Set(
      this.beatIndex === 2
        ? ['Strait of Hormuz']
        : this.chokepointMode === 'hormuz'
          ? ['Strait of Hormuz']
          : this.chokepointMode === 'blacksea'
            ? ['Kerch Strait', 'Bosporus Strait']
            : ['Bab el-Mandeb Strait', 'Suez Canal'],
    );

    for (const cp of this.core.beat02.chokepoints) {
      const pt = proj([cp.lon, cp.lat]);
      if (!pt) continue;
      const isFocus = focusNames.has(cp.name);
      const isSuez = cp.name === 'Suez Canal';
      const severe = cp.dropPct <= -40;
      const color = isSuez
        ? '#44ff88'
        : severe
          ? '#ef4444'
          : '#2d8a6e';

      const baseR = isFocus ? 7 : severe ? 4.5 : 2.5;
      if (isFocus || severe) {
        ctx.beginPath();
        ctx.arc(pt[0], pt[1], baseR + (isFocus ? 14 : 6) * pulse, 0, Math.PI * 2);
        ctx.strokeStyle = isSuez
          ? `rgba(68, 255, 136, ${(0.55 - 0.35 * pulse) * intensity})`
          : `rgba(239, 68, 68, ${(0.65 - 0.45 * pulse) * intensity})`;
        ctx.lineWidth = isFocus ? 1.8 : 1;
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.arc(pt[0], pt[1], baseR, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.globalAlpha = isFocus ? 1 : 0.72 * intensity;
      ctx.fill();
      ctx.globalAlpha = 1;

      if (isFocus && intensity > 0.8) {
        const tag = isSuez
          ? 'SUEZ CANAL (+15%)'
          : `${cp.name.toUpperCase()} (${cp.dropPct}%)`;
        this.drawTag(ctx, pt[0] + 12, pt[1] + 4, tag, color);
      }
    }
  }

  private drawHazardOverlay(
    ctx: CanvasRenderingContext2D,
    proj: ReturnType<typeof geoNaturalEarth1>,
    pulse: number,
  ): void {
    const pts = this.core.beat04.packedPoints;
    const maxDay = this.hazardDay;
    for (let i = 0; i < pts.length; i += 4) {
      const doy = pts[i + 2] ?? 0;
      if (doy > maxDay) continue;
      const lat = (pts[i] ?? 0) / 10;
      const lon = (pts[i + 1] ?? 0) / 10;
      const code = pts[i + 3] ?? 0;
      const p = proj([lon, lat]);
      if (!p) continue;

      const fresh = maxDay - doy <= 18;
      if (code < 100) {
        // USGS quake (code = mag * 10)
        const mag = code / 10;
        const r = mag >= 7.0 ? 4.8 : mag >= 6.0 ? 2.6 : 1.3;
        ctx.fillStyle = mag >= 7.0 ? '#ff4444' : fresh ? 'rgba(255, 136, 0, 0.9)' : 'rgba(234, 179, 8, 0.42)';
        ctx.beginPath();
        ctx.arc(p[0], p[1], r, 0, Math.PI * 2);
        ctx.fill();
      } else if (code === 100) {
        // GDACS alert
        ctx.fillStyle = 'rgba(239, 68, 68, 0.85)';
        ctx.beginPath();
        ctx.arc(p[0], p[1], 3.2, 0, Math.PI * 2);
        ctx.fill();
      } else if (code === 200) {
        // EONET wildfire
        ctx.fillStyle = fresh ? 'rgba(249, 115, 22, 0.75)' : 'rgba(249, 115, 22, 0.25)';
        ctx.fillRect(p[0] - 1, p[1] - 1, 2, 2);
      } else {
        // EONET flood/storm
        ctx.fillStyle = 'rgba(59, 130, 246, 0.48)';
        ctx.fillRect(p[0] - 1.2, p[1] - 1.2, 2.4, 2.4);
      }
    }

    for (const a of this.core.beat04.anchors) {
      const p = proj([a.lon, a.lat]);
      if (!p) continue;
      const isActive = this.activeAnchorId === a.id;
      const color = a.kind === 'flood' ? '#3b82f6' : a.kind === 'outbreak' ? '#ff4444' : a.kind === 'fire' ? '#f97316' : '#ef4444';
      this.drawBeacon(ctx, p[0], p[1], color, isActive ? pulse : 0.4, isActive ? a.short.toUpperCase() : undefined);
    }
  }

  private drawUcdpOverlay(
    ctx: CanvasRenderingContext2D,
    proj: ReturnType<typeof geoNaturalEarth1>,
    pulse: number,
  ): void {
    const cells = this.core.beat05.packedCells;
    for (let i = 0; i < cells.length; i += 4) {
      const lat = cells[i] ?? 0;
      const lon = cells[i + 1] ?? 0;
      const cnt = cells[i + 2] ?? 1;
      const deaths = cells[i + 3] ?? 0;
      const p = proj([lon, lat]);
      if (!p) continue;
      const weight = Math.log10(Math.max(1, deaths + cnt * 2));
      const r = Math.max(2, Math.min(13, weight * 2.7));
      ctx.fillStyle = deaths >= 500
        ? 'rgba(239, 68, 68, 0.62)'
        : deaths >= 50
          ? 'rgba(249, 115, 22, 0.46)'
          : 'rgba(234, 179, 8, 0.30)';
      ctx.beginPath();
      ctx.arc(p[0], p[1], r, 0, Math.PI * 2);
      ctx.fill();
    }

    // Highlight top 4 lethal UCDP countries
    for (const c of this.core.beat05.topCountries.slice(0, 4)) {
      if (c.lat === null || c.lon === null) continue;
      const p = proj([c.lon, c.lat]);
      if (!p) continue;
      this.drawBeacon(ctx, p[0], p[1], '#ef4444', pulse * 0.7, c.name.toUpperCase());
    }
  }

  private drawWindowOverlay(
    ctx: CanvasRenderingContext2D,
    proj: ReturnType<typeof geoNaturalEarth1>,
    win: CountryWindow2026,
    pulse: number,
  ): void {
    // Plot real inside-border 2026 multi-sensor telemetry pins (conflicts, wildfires, floods/storms/volcanoes, quakes)
    for (const [lon, lat, kind] of win.pins) {
      const pt = proj([lon, lat]);
      if (!pt) continue;
      if (kind === 'c') {
        ctx.beginPath();
        ctx.arc(pt[0], pt[1], 5 + 4 * pulse, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(239, 68, 68, 0.22)';
        ctx.fill();
        ctx.beginPath();
        ctx.arc(pt[0], pt[1], 3.1, 0, Math.PI * 2);
        ctx.fillStyle = '#ef4444';
        ctx.fill();
      } else if (kind === 'w') {
        ctx.beginPath();
        ctx.arc(pt[0], pt[1], 2.7, 0, Math.PI * 2);
        ctx.fillStyle = '#f97316';
        ctx.fill();
      } else if (kind === 'f') {
        ctx.beginPath();
        ctx.arc(pt[0], pt[1], 3.4, 0, Math.PI * 2);
        ctx.fillStyle = '#eab308';
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.arc(pt[0], pt[1], 4.6, 0, Math.PI * 2);
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 1.4;
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(pt[0], pt[1], 2.1, 0, Math.PI * 2);
        ctx.fillStyle = '#38bdf8';
        ctx.fill();
      }
    }

    const home = proj(win.centroid);
    if (win.chokepoint.direct) {
      const cp = this.core.beat02.chokepoints.find((c) => c.name === win.chokepoint.name);
      if (home && cp) {
        const cpPt = proj([cp.lon, cp.lat]);
        if (cpPt) {
          ctx.save();
          ctx.setLineDash([4, 4]);
          ctx.strokeStyle = 'rgba(68, 255, 136, 0.5)';
          ctx.lineWidth = 1.3;
          ctx.beginPath();
          ctx.moveTo(home[0], home[1]);
          ctx.lineTo(cpPt[0], cpPt[1]);
          ctx.stroke();
          ctx.restore();
          this.drawBeacon(
            ctx,
            cpPt[0],
            cpPt[1],
            cp.dropPct <= -20 ? '#ff8800' : '#44ff88',
            pulse * 0.6,
            cp.name.toUpperCase(),
          );
        }
      }
    }
    if (home) {
      this.drawBeacon(ctx, home[0], home[1], '#44ff88', pulse, win.name.toUpperCase());
    }
  }

  private renderOrbitalLimb(ctx: CanvasRenderingContext2D, w: number, h: number, now: number): void {
    // Deep orbital space gradient
    const bgGrad = ctx.createLinearGradient(0, 0, 0, h);
    bgGrad.addColorStop(0, '#030711');
    bgGrad.addColorStop(0.65, '#061121');
    bgGrad.addColorStop(1, '#091b2e');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, w, h);

    // Subtle deterministic starfield
    ctx.fillStyle = 'rgba(226, 232, 240, 0.5)';
    for (let i = 0; i < 64; i++) {
      const sx = ((i * 197.3) % 1) * w;
      const sy = ((i * 73.17) % 0.65) * h;
      const sz = i % 5 === 0 ? 1.5 : 0.9;
      ctx.fillRect(sx, sy, sz, sz);
    }

    // Glowing Earth horizon arc at bottom
    const r = Math.max(w, h) * 1.15;
    const cx = w * 0.52;
    const cy = h + r * 0.84;

    const limbGlow = ctx.createRadialGradient(cx, cy, r - 24, cx, cy, r + 42);
    limbGlow.addColorStop(0, 'rgba(6, 24, 42, 0.95)');
    limbGlow.addColorStop(0.45, 'rgba(59, 130, 246, 0.55)');
    limbGlow.addColorStop(0.68, 'rgba(68, 255, 136, 0.16)');
    limbGlow.addColorStop(1, 'rgba(5, 12, 23, 0)');
    ctx.fillStyle = limbGlow;
    ctx.beginPath();
    ctx.arc(cx, cy, r + 42, Math.PI * 1.1, Math.PI * 1.9);
    ctx.fill();

    // Earth body silhouette
    ctx.fillStyle = '#030c18';
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();

    // Razor atmospheric edge
    ctx.strokeStyle = 'rgba(125, 211, 252, 0.8)';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(cx, cy, r, Math.PI * 1.15, Math.PI * 1.85);
    ctx.stroke();

    // Space trajectory curve lifting off Earth's limb toward Moon / Orbit target
    const isNarrow = w < 700;
    const startX = w * 0.24;
    const startY = h * 0.84;
    const ctrlX = w * 0.46;
    const ctrlY = isNarrow ? h * 0.36 : h * 0.22;
    const endX = isNarrow ? w * 0.88 : w * 0.84;
    const endY = isNarrow ? h * 0.16 : h * 0.24;

    ctx.save();
    if (isNarrow) ctx.globalAlpha = 0.45;

    // Moon disc
    ctx.beginPath();
    ctx.arc(endX, endY, isNarrow ? 12 : 16, 0, Math.PI * 2);
    ctx.fillStyle = '#cbd5e1';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(endX - 4, endY - 3, isNarrow ? 12 : 16, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(15, 23, 42, 0.35)';
    ctx.fill();
    if (!isNarrow) {
      this.drawTag(ctx, endX - 24, endY - 24, this.artemisProgress < 0.36 ? 'MOON · FAR-SIDE FLYBY' : 'ORBIT · FULL RECOVERY', '#cbd5e1');
    }

    // Dashed full trajectory
    ctx.save();
    ctx.setLineDash([5, 5]);
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(startX, startY);
    ctx.quadraticCurveTo(ctrlX, ctrlY, endX, endY);
    ctx.stroke();
    ctx.restore();

    // Active progress arc + spacecraft marker
    const t = this.artemisProgress;
    const steps = 48;
    ctx.strokeStyle = '#44ff88';
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    for (let i = 0; i <= steps; i++) {
      const s = (i / steps) * t;
      const x = (1 - s) * (1 - s) * startX + 2 * (1 - s) * s * ctrlX + s * s * endX;
      const y = (1 - s) * (1 - s) * startY + 2 * (1 - s) * s * ctrlY + s * s * endY;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    const curX = (1 - t) * (1 - t) * startX + 2 * (1 - t) * t * ctrlX + t * t * endX;
    const curY = (1 - t) * (1 - t) * startY + 2 * (1 - t) * t * ctrlY + t * t * endY;
    const pulse = this.reduced ? 0.5 : (Math.sin((now - this.startMs) * 0.004) + 1) / 2;
    const craftLabel = isNarrow ? undefined : (t < 0.36 ? 'ARTEMIS II' : 'STARSHIP');
    this.drawBeacon(ctx, curX, curY, '#44ff88', pulse, craftLabel);
    ctx.restore();
  }

  private drawBeacon(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    color: string,
    pulse: number,
    label?: string,
  ): void {
    ctx.beginPath();
    ctx.arc(x, y, 5 + 12 * pulse, 0, Math.PI * 2);
    ctx.strokeStyle = color;
    ctx.globalAlpha = Math.max(0.15, 0.7 - 0.55 * pulse);
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.globalAlpha = 1;

    ctx.beginPath();
    ctx.arc(x, y, 4.2, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();

    if (label) {
      this.drawTag(ctx, x + 10, y + 4, label, color);
    }
  }

  private drawTag(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    text: string,
    color: string,
  ): void {
    ctx.font = '600 10px "SF Mono", Monaco, ui-monospace, monospace';
    const tw = ctx.measureText(text).width;
    const clampedX = Math.min(x, this.width - tw - 16);
    ctx.fillStyle = 'rgba(10, 10, 12, 0.85)';
    ctx.fillRect(clampedX - 5, y - 11, tw + 10, 16);
    ctx.strokeStyle = color;
    ctx.globalAlpha = 0.5;
    ctx.lineWidth = 1;
    ctx.strokeRect(clampedX - 5, y - 11, tw + 10, 16);
    ctx.globalAlpha = 1;
    ctx.fillStyle = '#e8e8e8';
    ctx.fillText(text, clampedX, y + 1);
  }
}
