import { useRef, useState } from 'react';
import { MAX_WALLPAPER_BYTES, WALLPAPER_PRESETS, useWallpaper } from '../app/WallpaperProvider';
import { useToast } from '../app/ToastProvider';
import { Icon } from './Icon';

/**
 * Wallpaper controls. Presets are pure CSS, an uploaded picture is resized and
 * kept on this device, and the dim/blur sliders exist so a busy photo can never
 * make the cards or the board hard to read.
 */
export function WallpaperSettings() {
  const wallpaper = useWallpaper();
  const toast = useToast();
  const fileInput = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);

  const upload = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    try {
      await wallpaper.uploadImage(file);
      toast.success('Wallpaper updated', 'Your picture is stored on this device only.');
    } catch (error) {
      toast.error('Could not use that picture', error instanceof Error ? error.message : 'Try another image.');
    } finally {
      setBusy(false);
      if (fileInput.current) fileInput.current.value = '';
    }
  };

  return (
    <section className="card" data-testid="wallpaper-settings" aria-labelledby="wallpaper-title">
      <div className="card-header">
        <div>
          <h2 className="card-title" id="wallpaper-title">Wallpaper</h2>
          <p className="card-subtitle">Choose a background for the app. Cards and the board stay solid, so nothing becomes hard to read.</p>
        </div>
        <button className="btn btn-sm" type="button" onClick={() => { wallpaper.reset(); toast.success('Wallpaper reset', 'Back to the default background.'); }}>
          <Icon name="refresh" size={14} /> Reset to default
        </button>
      </div>

      <div className="wallpaper-grid" role="group" aria-label="Wallpaper presets">
        {WALLPAPER_PRESETS.map((preset) => (
          <button
            key={preset.id}
            type="button"
            className="wallpaper-swatch"
            aria-pressed={!wallpaper.custom && wallpaper.preset === preset.id}
            onClick={() => wallpaper.setPreset(preset.id)}
          >
            <span className="wallpaper-swatch-preview" style={{ backgroundImage: preset.css }} aria-hidden="true" />
            <span className="wallpaper-swatch-label">{preset.label}</span>
            <span className="wallpaper-swatch-note">{preset.note}</span>
          </button>
        ))}
      </div>

      <div className="stack" style={{ gap: '.75rem', marginTop: '1rem' }}>
        <div className="row-wrap" style={{ gap: '.5rem' }}>
          <label className={`btn btn-sm${busy ? ' disabled' : ''}`} style={{ cursor: 'pointer' }}>
            <Icon name="download" size={14} /> {busy ? 'Preparing…' : 'Upload a picture'}
            <input
              ref={fileInput}
              type="file"
              accept="image/*"
              aria-label="Upload a wallpaper picture"
              style={{ display: 'none' }}
              disabled={busy}
              onChange={(event) => void upload(event.target.files?.[0])}
            />
          </label>
          {wallpaper.custom && (
            <button className="btn btn-sm btn-ghost" type="button" onClick={() => { wallpaper.clearImage(); toast.success('Picture removed'); }}>
              <Icon name="close" size={14} /> Remove picture
            </button>
          )}
          <span className="tiny muted">JPG, PNG or WebP up to 2 MB. Resized on this device — nothing is uploaded.</span>
        </div>

        <label className="wallpaper-slider">
          <span className="field-label">Dim the background · {wallpaper.dim}%</span>
          <input type="range" min={0} max={90} step={5} value={wallpaper.dim} disabled={!wallpaper.active}
            aria-label="Wallpaper dim"
            onChange={(event) => wallpaper.setDim(Number(event.target.value))} />
          <span className="tiny muted">Higher dimming keeps text readable on bright pictures.</span>
        </label>

        <label className="wallpaper-slider">
          <span className="field-label">Blur · {wallpaper.blur}px</span>
          <input type="range" min={0} max={16} step={1} value={wallpaper.blur} disabled={!wallpaper.active}
            aria-label="Wallpaper blur"
            onChange={(event) => wallpaper.setBlur(Number(event.target.value))} />
          <span className="tiny muted">A soft blur makes busy photos calmer behind the board.</span>
        </label>

        <p className="tiny muted" style={{ margin: 0 }}>
          Maximum upload size: {Math.round(MAX_WALLPAPER_BYTES / (1024 * 1024))} MB. Your choice is remembered on this device.
        </p>
      </div>
    </section>
  );
}
