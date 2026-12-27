(() => {
  const FONT_STACKS = {
    system: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
    arial: "Arial, Helvetica, sans-serif",
    georgia: 'Georgia, "Times New Roman", serif',
    verdana: "Verdana, Geneva, sans-serif",
  };

  function isColor(value) {
    return /^#[0-9a-fA-F]{6}$/.test(value || "");
  }

  function blend(color, target, amount) {
    if (!isColor(color)) return target;
    const from = [1, 3, 5].map((index) => parseInt(color.slice(index, index + 2), 16));
    const to = [1, 3, 5].map((index) => parseInt(target.slice(index, index + 2), 16));
    return `#${from.map((part, index) => Math.round(part + (to[index] - part) * amount).toString(16).padStart(2, "0")).join("")}`;
  }

  window.applySchoolBranding = (settings = {}) => {
    const root = document.documentElement.style;
    const background = isColor(settings.background_color) ? settings.background_color : "#0c0d10";
    const primary = isColor(settings.primary_color) ? settings.primary_color : "#d4af37";
    const text = isColor(settings.text_color) ? settings.text_color : "#f3f4f6";
    const primaryRgb = [1, 3, 5].map((index) => parseInt(primary.slice(index, index + 2), 16));
    const backgroundRgb = [1, 3, 5].map((index) => parseInt(background.slice(index, index + 2), 16));
    const luminance = 0.2126 * backgroundRgb[0] + 0.7152 * backgroundRgb[1] + 0.0722 * backgroundRgb[2];
    const primaryLuminance = 0.2126 * primaryRgb[0] + 0.7152 * primaryRgb[1] + 0.0722 * primaryRgb[2];
    const surface = luminance < 128 ? blend(background, "#ffffff", 0.07) : blend(background, "#000000", 0.05);
    const border = luminance < 128 ? blend(background, "#ffffff", 0.2) : blend(background, "#000000", 0.16);
    const muted = blend(text, background, 0.4);

    root.setProperty("--bg", background);
    root.setProperty("--panel", surface);
    root.setProperty("--input-bg", surface);
    root.setProperty("--topbar", blend(background, luminance < 128 ? "#ffffff" : "#000000", 0.035));
    root.setProperty("--border", border);
    root.setProperty("--gold", primary);
    root.setProperty("--gold-soft", `rgba(${primaryRgb.join(", ")}, 0.14)`);
    root.setProperty("--gold-border", `rgba(${primaryRgb.join(", ")}, 0.35)`);
    root.setProperty("--accent-text", primaryLuminance < 140 ? "#ffffff" : "#111111");
    root.setProperty("--text", text);
    root.setProperty("--muted", muted);
    root.setProperty("--font-family", FONT_STACKS[settings.font_family] || FONT_STACKS.system);
  };
})();
