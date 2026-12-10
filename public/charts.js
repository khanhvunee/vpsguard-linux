window.KeenCharts = (() => {
  function niceScale(maxVal, minCeil = 1000) {
    const val = Math.max(maxVal * 1.2, minCeil);
    const pow = Math.pow(10, Math.floor(Math.log10(val)));
    const norm = val / pow;
    let nice = 10;
    if (norm <= 1.2) nice = 1.2;
    else if (norm <= 2) nice = 2;
    else if (norm <= 5) nice = 5;
    else nice = 10;
    return nice * pow;
  }

  function formatBitRate(bitsPerSec) {
    const bps = Math.max(0, Number(bitsPerSec) || 0);
    if (bps >= 1e9) return `${(bps / 1e9).toFixed(2)} Gbit/s`;
    if (bps >= 1e6) return `${(bps / 1e6).toFixed(2)} Mbit/s`;
    if (bps >= 1e3) return `${(bps / 1e3).toFixed(1)} kbit/s`;
    return `${Math.round(bps)} bit/s`;
  }

  function formatByteRate(bytesPerSec) {
    const b = Math.max(0, Number(bytesPerSec) || 0);
    if (b >= 1024 * 1024 * 1024) return `${(b / (1024 ** 3)).toFixed(2)} GB/s`;
    if (b >= 1024 * 1024) return `${(b / (1024 ** 2)).toFixed(2)} MB/s`;
    if (b >= 1024) return `${(b / 1024).toFixed(1)} KB/s`;
    return `${Math.round(b)} B/s`;
  }

  function drawDualSeries(canvas, {
    points = [],
    seriesA, // { key, color, fill }
    seriesB, // { key, color, fill }
    maxFixed = null,
    minScale = 100_000, // e.g. 100 kbit/s
    unitFormatter = formatBitRate,
  }) {
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(rect.width);
    const h = Math.round(rect.height);
    if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
      canvas.width = w * dpr;
      canvas.height = h * dpr;
    }

    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const padTop = 16;
    const padBottom = 6;
    const padLeft = 2;
    const padRight = 2;
    const plotW = w - padLeft - padRight;
    const plotH = h - padTop - padBottom;

    // Determine Y scale
    let maxData = 0;
    for (const pt of points) {
      const va = Number(pt[seriesA.key]) || 0;
      const vb = seriesB ? (Number(pt[seriesB.key]) || 0) : 0;
      if (va > maxData) maxData = va;
      if (vb > maxData) maxData = vb;
    }
    const yMax = maxFixed !== null ? maxFixed : niceScale(maxData, minScale);

    // Dotted gridlines (Keenetic NX31 style)
    ctx.save();
    ctx.strokeStyle = 'rgba(127, 145, 168, 0.22)';
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 3]);
    const hLines = 3;
    for (let i = 0; i <= hLines; i++) {
      const y = Math.round(padTop + (plotH * i) / hLines) + 0.5;
      ctx.beginPath();
      ctx.moveTo(padLeft, y);
      ctx.lineTo(w - padRight, y);
      ctx.stroke();
    }
    const vLines = 6;
    for (let i = 0; i <= vLines; i++) {
      const x = Math.round(padLeft + (plotW * i) / vLines) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, padTop);
      ctx.lineTo(x, h - padBottom);
      ctx.stroke();
    }
    ctx.restore();

    // Top-right max scale label
    ctx.fillStyle = '#7f91a8';
    ctx.font = '11px Consolas, monospace';
    ctx.textAlign = 'right';
    ctx.fillText(unitFormatter(yMax), w - 6, 11);

    if (points.length < 2) return;

    const totalSlots = Math.max(points.length, 60);
    const offset = totalSlots - points.length;

    const drawOne = (s) => {
      if (!s) return;
      ctx.save();
      ctx.beginPath();
      for (let i = 0; i < points.length; i++) {
        const x = padLeft + ((offset + i) / (totalSlots - 1)) * plotW;
        const val = Math.max(0, Math.min(yMax, Number(points[i][s.key]) || 0));
        const y = padTop + plotH - (val / yMax) * plotH;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = s.color;
      ctx.lineWidth = 1.8;
      ctx.stroke();

      // Area fill
      const lastX = padLeft + ((offset + points.length - 1) / (totalSlots - 1)) * plotW;
      const firstX = padLeft + (offset / (totalSlots - 1)) * plotW;
      ctx.lineTo(lastX, padTop + plotH);
      ctx.lineTo(firstX, padTop + plotH);
      ctx.closePath();
      ctx.fillStyle = s.fill;
      ctx.fill();
      ctx.restore();
    };

    drawOne(seriesA);
    drawOne(seriesB);
  }

  return {
    drawDualSeries,
    formatBitRate,
    formatByteRate,
  };
})();
