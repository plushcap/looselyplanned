import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { errorText } from './lib/api.ts';
import { Modal, toast } from './ui.tsx';

/** Shown at most this wide, in CSS pixels, while cropping. */
const CROP_VIEW = 300;
/** What to keep, in the picture's own pixels. It is as tall as its shape makes it. */
interface Frame {
  x: number;
  y: number;
  side: number;
}
/** The shape a photo is kept in: how many times as wide as it is tall, and the most pixels across. */
const SQUARE = { ratio: 1, most: 1024 };
export const LANDSCAPE = { ratio: 1.6, most: 1440 };
type Shape = typeof SQUARE;
/** Choose the part of a photo to keep: drag it, or move it with the arrow keys, and zoom with the slider. */
export function PhotoCrop({
  file,
  shape = SQUARE,
  onClose,
  onSave,
}: {
  file: File;
  shape?: Shape;
  onClose: () => void;
  onSave: (imageBase64: string) => Promise<unknown>;
}) {
  const [image, setImage] = useState<ImageBitmap | null>(null);
  // The newest onClose, without reloading the picture each time the page draws again.
  const closing = useRef(onClose);
  useEffect(() => {
    closing.current = onClose;
  });
  // The dialog owns the decoded picture, and lets it go however it closes.
  useEffect(() => {
    let bitmap: ImageBitmap | undefined,
      gone = false;
    createImageBitmap(file).then(
      (b) => {
        if (gone) {
          b.close();
          return;
        }
        if (Math.min(b.width, b.height) < 64) {
          b.close();
          toast('That picture is too small: use one at least 64 pixels each way.', { bad: true });
          closing.current();
          return;
        }
        bitmap = b;
        setImage(b);
      },
      () => {
        if (!gone) {
          toast('That picture can’t be read. Use a JPEG, PNG or WebP.', { bad: true });
          closing.current();
        }
      },
    );
    return () => {
      gone = true;
      bitmap?.close();
    };
  }, [file]);
  return image ? <Cropper image={image} shape={shape} onClose={onClose} onSave={onSave} /> : null;
}
function Cropper({
  image,
  shape: { ratio, most },
  onClose,
  onSave,
}: {
  image: ImageBitmap;
  shape: Shape;
  onClose: () => void;
  onSave: (imageBase64: string) => Promise<unknown>;
}) {
  const w = image.width,
    h = image.height,
    // The widest frame of this shape that fits.
    widest = Math.min(w, h * ratio),
    what = ratio === 1 ? 'square' : 'frame',
    view = Math.min(1, CROP_VIEW / Math.max(w, h));
  const [box, setBox] = useState<Frame>({ x: (w - widest) / 2, y: (h - widest / ratio) / 2, side: widest }),
    [saving, setSaving] = useState(false);
  const drag = useRef<{ px: number; py: number; x: number; y: number; scale: number } | null>(null),
    canvas = useRef<HTMLCanvasElement>(null),
    frame = useRef<HTMLDivElement>(null);
  const fit = (b: Frame): Frame => ({
    side: b.side,
    x: Math.min(Math.max(0, b.x), w - b.side),
    y: Math.min(Math.max(0, b.y), h - b.side / ratio),
  });
  useLayoutEffect(() => {
    const c = canvas.current!;
    c.getContext('2d')!.drawImage(image, 0, 0, c.width, c.height);
  }, [image]);
  const zoom = (percent: number) =>
    setBox((b) => {
      const side = Math.max(1, (widest * percent) / 100);
      return fit({ side, x: b.x + (b.side - side) / 2, y: b.y + (b.side - side) / ratio / 2 });
    });
  const keys: Record<string, [number, number]> = {
    ArrowLeft: [-1, 0],
    ArrowRight: [1, 0],
    ArrowUp: [0, -1],
    ArrowDown: [0, 1],
  };
  const close = () => {
    if (!saving) onClose();
  };
  const save = async () => {
    setSaving(true);
    const size = Math.max(1, Math.min(Math.round(box.side), most)),
      tall = Math.max(1, Math.round(size / ratio)),
      out = Object.assign(document.createElement('canvas'), { width: size, height: tall });
    out.getContext('2d')!.drawImage(image, box.x, box.y, box.side, box.side / ratio, 0, 0, size, tall);
    // A failed save keeps the dialog and the crop, to try again.
    const saved = await onSave(out.toDataURL('image/jpeg', 0.9).split(',')[1]!).then(
      () => true,
      (e: unknown) => {
        toast(errorText(e), { bad: true });
        return false;
      },
    );
    setSaving(false);
    if (!saved) return;
    toast('Photo saved');
    onClose();
  };
  const pct = (n: number, of: number) => `${(100 * n) / of}%`;
  return (
    <Modal title="Crop the photo" onClose={close}>
      <div className="stack">
        <p className="muted">Drag the {what}, or use the arrow keys, to choose what to keep.</p>
        {/* Placed in percentages of the picture, so it lines up however wide the dialog draws it. */}
        <div ref={frame} className="crop" style={{ width: w * view, aspectRatio: `${w} / ${h}` }}>
          <canvas ref={canvas} width={Math.round(w * view)} height={Math.round(h * view)} aria-hidden />
          <button
            type="button"
            className="crop-box"
            aria-label={`The ${what} to keep. Arrow keys move it.`}
            style={{
              left: pct(box.x, w),
              top: pct(box.y, h),
              width: pct(box.side, w),
              height: pct(box.side / ratio, h),
            }}
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId);
              drag.current = {
                px: e.clientX,
                py: e.clientY,
                x: box.x,
                y: box.y,
                scale: frame.current!.getBoundingClientRect().width / w,
              };
            }}
            onPointerMove={(e) => {
              const d = drag.current;
              if (d)
                setBox((b) =>
                  fit({ ...b, x: d.x + (e.clientX - d.px) / d.scale, y: d.y + (e.clientY - d.py) / d.scale }),
                );
            }}
            onPointerUp={() => {
              drag.current = null;
            }}
            onPointerCancel={() => {
              drag.current = null;
            }}
            onKeyDown={(e) => {
              const k = keys[e.key];
              if (!k) return;
              e.preventDefault();
              const step = Math.max(1, box.side / (e.shiftKey ? 4 : 20));
              setBox((b) => fit({ ...b, x: b.x + k[0] * step, y: b.y + k[1] * step }));
            }}
          />
        </div>
        <label className="row">
          <span className="muted">Zoom</span>
          <input
            type="range"
            className="grow"
            min={20}
            max={100}
            value={120 - Math.round((100 * box.side) / widest)}
            onChange={(e) => zoom(120 - Number(e.target.value))}
            aria-valuetext={`${Math.round((100 * widest) / box.side)}%`}
          />
        </label>
        <div className="row between">
          <button type="button" className="btn" disabled={saving} onClick={close}>
            Cancel
          </button>
          <button type="button" className="btn primary" disabled={saving} onClick={() => void save()}>
            {saving ? 'Saving…' : 'Save photo'}
          </button>
        </div>
      </div>
    </Modal>
  );
}
