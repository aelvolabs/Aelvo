export interface Point2D {
  readonly x: number;
  readonly y: number;
}

export interface Rect2D {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface ImageTransformMetadata {
  readonly sourceBounds: Rect2D;
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly dpiScale: number;
}

export function physicalToLogical(pt: Point2D, dpiScale: number): Point2D {
  const s = dpiScale > 0 ? dpiScale : 1;
  return { x: Math.round(pt.x / s), y: Math.round(pt.y / s) };
}

export function logicalToPhysical(pt: Point2D, dpiScale: number): Point2D {
  const s = dpiScale > 0 ? dpiScale : 1;
  return { x: Math.round(pt.x * s), y: Math.round(pt.y * s) };
}

export function screenToWindow(pt: Point2D, windowBounds: Rect2D): Point2D {
  return { x: pt.x - windowBounds.x, y: pt.y - windowBounds.y };
}

export function windowToScreen(pt: Point2D, windowBounds: Rect2D): Point2D {
  return { x: pt.x + windowBounds.x, y: pt.y + windowBounds.y };
}

export function modelImageToScreen(pt: Point2D, meta: ImageTransformMetadata): Point2D {
  const scaleX = meta.sourceBounds.width / Math.max(1, meta.imageWidth);
  const scaleY = meta.sourceBounds.height / Math.max(1, meta.imageHeight);
  return {
    x: Math.round(meta.sourceBounds.x + pt.x * scaleX),
    y: Math.round(meta.sourceBounds.y + pt.y * scaleY),
  };
}

export function screenToModelImage(pt: Point2D, meta: ImageTransformMetadata): Point2D {
  const scaleX = meta.imageWidth / Math.max(1, meta.sourceBounds.width);
  const scaleY = meta.imageHeight / Math.max(1, meta.sourceBounds.height);
  return {
    x: Math.round((pt.x - meta.sourceBounds.x) * scaleX),
    y: Math.round((pt.y - meta.sourceBounds.y) * scaleY),
  };
}

export function browserDocumentToViewport(
  pt: Point2D,
  scroll: Point2D,
  zoom = 1,
): Point2D {
  const z = zoom > 0 ? zoom : 1;
  return {
    x: Math.round((pt.x - scroll.x) * z),
    y: Math.round((pt.y - scroll.y) * z),
  };
}

export function browserViewportToDocument(
  pt: Point2D,
  scroll: Point2D,
  zoom = 1,
): Point2D {
  const z = zoom > 0 ? zoom : 1;
  return {
    x: Math.round(pt.x / z + scroll.x),
    y: Math.round(pt.y / z + scroll.y),
  };
}
