import type { MarketPreviewImage, MarketPreviewLabels } from "../api/client";
import { CLASS_COLOR_PRESETS } from "../utils/classColors";

// Draws boxes and polygons over a preview photo. The SVG uses the photo's own
// pixel space with "slice", which crops exactly like the img's object-fit: cover.
// A dark halo under a thick class-colored line keeps labels readable on bright and dark photos.
export function PreviewLabels({ image, classes }: { image: MarketPreviewImage; classes: MarketPreviewLabels["classes"] }) {
  const { width, height } = image;
  const colors = new Map(classes.map(item => [item.id, item.color]));
  const color = (id: number) => colors.get(id) ?? CLASS_COLOR_PRESETS[id % CLASS_COLOR_PRESETS.length].value;
  return <svg className="preview-labels" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="xMidYMid slice" aria-hidden="true">
    {image.shapes.map((shape, i) => {
      const stroke = color(shape.class_id);
      const halo = { fill: "none", stroke: "rgba(0, 0, 0, 0.55)", strokeWidth: 3, vectorEffect: "non-scaling-stroke" } as const;
      const line = { fill: stroke, fillOpacity: 0.28, stroke, strokeWidth: 1.5, strokeLinejoin: "round", vectorEffect: "non-scaling-stroke" } as const;
      if (shape.points && shape.points.length >= 6) {
        const pairs = [];
        for (let k = 0; k + 1 < shape.points.length; k += 2) pairs.push(`${shape.points[k] * width},${shape.points[k + 1] * height}`);
        const points = pairs.join(" ");
        return <g key={i}><polygon points={points} {...halo} /><polygon points={points} {...line} /></g>;
      }
      const box = { x: (shape.cx - shape.w / 2) * width, y: (shape.cy - shape.h / 2) * height, width: shape.w * width, height: shape.h * height };
      return <g key={i}><rect {...box} {...halo} /><rect {...box} {...line} /></g>;
    })}
  </svg>;
}
