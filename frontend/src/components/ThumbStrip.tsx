import { useEffect, useRef, useState, type WheelEvent } from "react";

import { imageResourceUrl, type ImageRow } from "../api/client";
import { AuthenticatedImage } from "./AuthenticatedImage";
import { Icon } from "./Icon";

interface ThumbStripProps {
  statusLabel?: (image: ImageRow) => string;
  total: number;
  currentIndex: number;
  items?: Map<number, ImageRow>;
  thumbnailAt?: (index: number) => string;
  onSelect: (index: number) => void;
  onNavigate: (offset: -1 | 1) => void;
  onRangeRequest?: (from: number, to: number) => void;
}

const THUMB_SLOT_WIDTH = 90 + 10;
const MAX_VISIBLE_THUMBS = 17;

function clamp(value: number, minimum: number, maximum: number) {
  return Math.min(maximum, Math.max(minimum, value));
}

export function ThumbStrip({
  statusLabel,
  total,
  currentIndex,
  items,
  thumbnailAt,
  onSelect,
  onNavigate,
  onRangeRequest,
}: ThumbStripProps) {
  const wheelDeltaRef = useRef(0);
  const lastWheelAtRef = useRef(0);
  const [list, setList] = useState<HTMLDivElement | null>(null);
  const [visibleCount, setVisibleCount] = useState(0);
  const [scrubValue, setScrubValue] = useState<number | null>(null);

  useEffect(() => {
    if (!list) return;
    const measure = () => {
      setVisibleCount(clamp(Math.round((list.clientWidth + 10) / THUMB_SLOT_WIDTH), 1, MAX_VISIBLE_THUMBS));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    return () => observer.disconnect();
  }, [list]);

  const count = Math.min(visibleCount, total);
  const start = clamp(currentIndex - Math.floor(count / 2), 0, total - count);
  const visible = Array.from({ length: count }, (_, offset) => start + offset);
  useEffect(() => {
    if (count) onRangeRequest?.(start, start + count);
  }, [onRangeRequest, start, count]);

  // 드래그 중에는 번호만 미리 보여 주고, 놓을 때 한 번만 저장과 이동을 요청한다.
  const position = scrubValue ?? currentIndex;
  const commit = () => {
    if (scrubValue !== null && scrubValue !== currentIndex) onSelect(scrubValue);
    setScrubValue(null);
  };

  const onWheel = (event: WheelEvent<HTMLElement>) => {
    if (event.ctrlKey || event.metaKey || Math.abs(event.deltaY) < Math.abs(event.deltaX)) return;
    wheelDeltaRef.current += event.deltaY;
    const now = performance.now();
    if (Math.abs(wheelDeltaRef.current) < 40 || now - lastWheelAtRef.current < 180) return;
    onNavigate(wheelDeltaRef.current > 0 ? 1 : -1);
    wheelDeltaRef.current = 0;
    lastWheelAtRef.current = now;
  };

  return (
    <footer className="thumb-strip" aria-label="이미지 썸네일" onWheel={onWheel}>
      <div className="thumb-position">
        <strong>{total ? (position + 1).toLocaleString() : 0} / {total.toLocaleString()}</strong>
        <input
          className="thumb-scrub"
          type="range"
          min={0}
          max={Math.max(0, total - 1)}
          value={position}
          style={{ backgroundImage: `linear-gradient(to right, var(--color-accent) ${total > 1 ? position / (total - 1) * 100 : 0}%, var(--color-line) 0)` }}
          aria-label="이미지 위치 이동"
          aria-valuetext={`${total}장 중 ${total ? position + 1 : 0}번째`}
          disabled={total <= 1}
          onChange={event => setScrubValue(event.currentTarget.valueAsNumber)}
          onPointerUp={commit}
          onPointerCancel={() => setScrubValue(null)}
          onKeyUp={commit}
        />
        <span>{total.toLocaleString()}장</span>
      </div>
      <div className="thumb-pager">
        <button type="button" aria-label="이전 이미지" disabled={currentIndex === 0} onClick={() => onNavigate(-1)}>
          <Icon name="chevron-left" size={20} />
        </button>
        <div className="thumb-list" ref={setList}>
          {visible.map(index => {
            const image = items?.get(index);
            const thumbnail = thumbnailAt?.(index) ?? (image && imageResourceUrl(image.id, "thumb"));
            const status = image && statusLabel?.(image);
            return (
              <button
                className="viewer-thumb"
                type="button"
                key={index}
                aria-label={`${index + 1}번 이미지`}
                aria-current={currentIndex === index ? "true" : undefined}
                onClick={() => onSelect(index)}
              >
                {thumbnail ? <AuthenticatedImage resourcePath={thumbnail} alt="" draggable="false" /> : null}
                <span className="thumb-number">{index + 1}</span>
                {status && <span className="thumb-status" title={status}>{status}</span>}
                {image?.is_modified && <span className="thumb-warning" title="수정됨">●</span>}
              </button>
            );
          })}
        </div>
        <button type="button" aria-label="다음 이미지" disabled={currentIndex >= total - 1} onClick={() => onNavigate(1)}>
          <Icon name="chevron-right" size={20} />
        </button>
      </div>
    </footer>
  );
}
