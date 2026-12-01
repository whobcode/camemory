// Finds the person in a picture (for portrait blur, studio light, color pop and background
// color) with MediaPipe's selfie segmenter. Everything is served from this site
// (/vendor/mediapipe) and only loaded the first time a portrait effect is used.

let segmenter = null;
let lastTs = 0;

export function loadSegmenter() {
  segmenter ??= (async () => {
    const { FilesetResolver, ImageSegmenter } = await import("/vendor/mediapipe/vision_bundle.mjs");
    const files = await FilesetResolver.forVisionTasks("/vendor/mediapipe/wasm");
    const make = (delegate) => ImageSegmenter.createFromOptions(files, {
      baseOptions: { modelAssetPath: "/vendor/mediapipe/selfie_segmenter.tflite", delegate },
      runningMode: "VIDEO",
      outputConfidenceMasks: true,
      outputCategoryMask: false,
    });
    try {
      return await make("GPU");
    } catch {
      return await make("CPU");
    }
  })();
  segmenter.catch(() => (segmenter = null));
  return segmenter;
}

/**
 * Returns a canvas whose red channel is how likely each pixel is part of a person,
 * in the same orientation as `el` (an image, canvas or playing video).
 */
export async function personMask(el, out = document.createElement("canvas")) {
  const seg = await loadSegmenter();
  const ts = Math.max(lastTs + 1, Math.round(performance.now()));
  lastTs = ts;
  await new Promise((resolve, reject) => {
    try {
      seg.segmentForVideo(el, ts, (result) => {
        const mask = result.confidenceMasks?.[0];
        if (mask) {
          const w = mask.width;
          const h = mask.height;
          const data = mask.getAsFloat32Array();
          if (out.width !== w || out.height !== h) {
            out.width = w;
            out.height = h;
          }
          const ctx = out.getContext("2d");
          const img = ctx.createImageData(w, h);
          for (let i = 0, j = 0; i < data.length; i++, j += 4) {
            const v = Math.round(data[i] * 255);
            img.data[j] = v;
            img.data[j + 1] = v;
            img.data[j + 2] = v;
            img.data[j + 3] = 255;
          }
          ctx.putImageData(img, 0, 0);
        }
        resolve();
      });
    } catch (err) {
      reject(err);
    }
  });
  return out;
}
