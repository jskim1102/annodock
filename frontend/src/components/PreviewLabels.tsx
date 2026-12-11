import type { MarketPreviewImage, MarketPreviewLabels } from "../api/client";
import { CLASS_COLOR_PRESETS } from "../utils/classColors";

// Draws boxes and polygons over a preview photo. The SVG uses the photo's own
// pixel space with "slice", which crops exactly like the img's object-fit: cover.
export function PreviewLabels({ image, classes }: { image: MarketPreviewImage; classes: MarketPreviewLabels["classes"] }) {
  const { width, height } = image;
  const colors = new Map(classes.map(item => [item.id, item.color]));
  const color = (id: number) => colors.get(id) ?? CLASS_COLOR_PRESETS[id % CLASS_COLOR_PRESETS.length].value;
  return <svg className="preview-labels" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="xMidYMid slice" aria-hidden="true">
    {image.shapes.map((shape, i) => {
      const stroke = color(shape.class_id);
      if (shape.points && shape.points.length >= 6) {
        const points = [];
        for (let k = 0; k + 1 < shape.points.length; k += 2) points.push(`${shape.points[k] * width},${shape.points[k + 1] * height}`);
        return <polygon key={i} points={points.join(" ")} fill={stroke} fillOpacity={0.2} stroke={stroke} strokeWidth={2} vectorEffect="non-scaling-stroke" />;
      }
      return <rect key={i} x={(shape.cx - shape.w / 2) * width} y={(shape.cy - shape.h / 2) * height}
        width={shape.w * width} height={shape.h * height} fill="none" stroke={stroke} strokeWidth={2} vectorEffect="non-scaling-stroke" />;
    })}
  </svg>;
}
