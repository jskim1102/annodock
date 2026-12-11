import { useEffect, useRef, useState } from "react";

import {
  getAdminMarketPreview,
  getAdminMarketPreviewLabels,
  getMarketPreview,
  getMarketPreviewLabels,
  type MarketPreviewLabels,
} from "../api/client";
import { Icon } from "./Icon";
import { PreviewLabels } from "./PreviewLabels";

export interface MarketPreviewTarget {
  id: number;
  title: string;
  meta: string;
  count: number;
  /** Published listings use the public preview; drafts (admins only) use the admin one. */
  published: boolean;
}

// The labeled preview photos of one dataset listing, opened from its market card.
export function MarketPreviewDialog({ target, onClose }: { target: MarketPreviewTarget; onClose: () => void }) {
  const { id, title, meta, count, published } = target;
  const close = useRef<HTMLButtonElement>(null);
  const [labels, setLabels] = useState<MarketPreviewLabels | null>(null);
  const [urls, setUrls] = useState<Record<number, string>>({});
  useEffect(() => { close.current?.focus(); }, []);
  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); onClose(); } };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [onClose]);
  useEffect(() => {
    const controller = new AbortController();
    const created: string[] = [];
    const readLabels = published ? getMarketPreviewLabels : getAdminMarketPreviewLabels;
    const readImage = published ? getMarketPreview : getAdminMarketPreview;
    void readLabels(id, controller.signal).then(result => {
      if (!controller.signal.aborted) setLabels(result);
    }).catch(() => { /* The photos stay visible without labels. */ });
    for (let n = 0; n < count; n++) {
      void readImage(id, n, controller.signal).then(blob => {
        if (controller.signal.aborted) return;
        const url = URL.createObjectURL(blob);
        created.push(url);
        setUrls(current => ({ ...current, [n]: url }));
      }).catch(() => { /* A missing photo keeps its placeholder. */ });
    }
    return () => { controller.abort(); created.forEach(url => URL.revokeObjectURL(url)); };
  }, [id, count, published]);
  return <div className="dialog-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="dialog market-preview-dialog" role="dialog" aria-modal="true" aria-labelledby="market-preview-title"
      onKeyDown={event => { if (event.key === "Tab") { event.preventDefault(); close.current?.focus(); } }}>
      <button ref={close} className="btn btn-ghost btn-sm dialog-close" type="button" aria-label="닫기" onClick={onClose}><Icon name="x" size={16} /></button>
      <h2 className="dialog-title" id="market-preview-title">{title}</h2>
      <p className="market-preview-meta">{meta}</p>
      {count ? <div className="market-preview-grid">{Array.from({ length: count }, (_, n) => {
        const image = labels?.images[n];
        return urls[n] ? <div className="preview-labeled" key={n}>
          <img src={urls[n]} alt={`${title} 미리보기 ${n + 1}`} />
          {image && labels ? <PreviewLabels image={image} classes={labels.classes} /> : null}
        </div> : <div key={n} aria-hidden="true" />;
      })}</div> : <p className="market-preview-none">미리볼 그림이 없습니다</p>}
    </section>
  </div>;
}
