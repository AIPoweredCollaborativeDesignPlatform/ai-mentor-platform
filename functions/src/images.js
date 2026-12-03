import { randomUUID } from 'node:crypto';
import { rehostToStorage } from './storage.js';

/**
 * Text-to-image via fal.ai (FLUX schnell by default), or image-to-image when `imageUrl` is given
 * (a URL or data URI; `strength` 0-1 = how far it may move away from the input). fal result URLs are
 * temporary, so each image is copied into Firebase Storage.
 */
export async function generateImage(prompt, { falKey, model, folder, imageUrl = null, strength = 0.85 }) {
  const body = imageUrl
    ? { prompt, image_url: imageUrl, strength, num_images: 1, enable_safety_checker: true }
    : { prompt, image_size: 'landscape_4_3', num_images: 1, enable_safety_checker: true };
  const res = await fetch(`https://fal.run/${model}`, {
    method: 'POST',
    headers: { Authorization: `Key ${falKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`Image generation failed (${res.status}): ${detail.slice(0, 200)}`);
  }
  const data = await res.json();
  const url = data?.images?.[0]?.url;
  if (!url) throw new Error('Image generation returned no image');
  return rehostToStorage(url, `generated/${folder}/${randomUUID()}.jpg`);
}

/** Generates all images in parallel; a failed image keeps an empty url instead of failing the batch. */
export async function generateImages(prompts, opts) {
  const results = await Promise.allSettled(prompts.map(p => generateImage(p, opts)));
  return results.map((r, i) => {
    if (r.status === 'fulfilled') return r.value;
    console.warn(`[images] prompt ${i} failed:`, r.reason?.message || r.reason);
    return '';
  });
}

// Sketch look added to every sketch prompt, so the style stays the same whatever the AI writes
export const SKETCH_STYLE = 'loose pencil product design idea sketch on white paper, black line art with light grey shading, a few construction lines, no text, no colour';
// Redrawing a shared image: only the object, never the sticky note, paper or notes around it
const CLEAN = 'plain clean white background, only the object, no paper texture, no sticky note, no handwriting, no text or annotations';
const REFINE_STYLES = [
  'clean, confident product design presentation sketch of the same object, black pencil line art with light grey shading on white paper, same form and proportions, no text',
  'photorealistic product render of the same object, soft studio lighting, neutral light background, same form and proportions, no text'
];

/** Idea sketches from text prompts (AI asset "sketch"); failed ones keep an empty url. */
export const generateSketches = (prompts, opts) => generateImages(prompts.map(p => `${p}. ${SKETCH_STYLE}`), opts);

// Whiteboard drawing -> 3 professional design sketches, or 3 realistic product images (image-to-image).
// The output keeps the input's aspect ratio (the drawing is rendered at its own proportions), so tall products are not cut.
const BOARD_STYLES = {
  refine: {
    style: 'professional product design presentation sketch of the same object, confident clean black ink line art with light grey marker shading, precise perspective, same form, proportions and viewpoint, plain white background, no text',
    strengths: [0.65, 0.72, 0.78],
    fallback: ['a faithful clean-up', 'with more resolved details', 'with refined proportions']
  },
  render: {
    style: 'photorealistic studio product photograph of the same object as a real manufactured product, soft studio lighting, soft shadow, plain light grey seamless background, whole object visible, same form, proportions and viewpoint, no text',
    strengths: [0.85, 0.85, 0.85],
    fallback: ['in matte white plastic', 'in natural wood and brushed metal', 'in dark grey fabric and black metal']
  }
};

/** mode 'refine' | 'render': three images of the drawing; `items` from sketchBrief keep them on topic. Failed ones are ''. */
export async function boardImages(imageDataUrl, mode, notes, opts, items = null) {
  const cfg = BOARD_STYLES[mode];
  const hint = notes ? ` The designers describe it as: ${notes}.` : '';
  const results = await Promise.allSettled(cfg.strengths.map((strength, i) =>
    generateImage(items?.[i] ? `${cfg.style}. The object: ${items[i].prompt}` : `${cfg.style}, ${cfg.fallback[i]}.${hint}`, { ...opts, imageUrl: imageDataUrl, strength })));
  return results.map(r => (r.status === 'fulfilled' ? r.value : ''));
}

// An uploaded image -> new images that develop it further (image-to-image)
const VARIATION_STYLES = [
  'the object in the input image developed further: the same idea with a cleaner, more resolved form',
  'a bolder variation of the object in the input image: change the overall form and proportions',
  'a variation of the object in the input image: a different mechanism, joint or way of use'
];

/**
 * Uploaded image -> 3 more images that take it further (image-to-image). They keep the look of the original
 * (a photo stays a photo, a sketch a sketch), so the UI calls them "more images from this one", not sketches.
 * `items` (from sketchBrief) are Claude's instructions for each one and keep them on the team's topic.
 */
export async function sketchVariations(imageUrl, notes, opts, items = null) {
  const hint = notes ? ` The designers say: ${notes}.` : '';
  const results = await Promise.allSettled(VARIATION_STYLES.map((style, i) =>
    generateImage(items?.[i] ? `${items[i].prompt}. ${CLEAN}` : `${style}. ${CLEAN}.${hint}`, { ...opts, imageUrl, strength: i === 0 ? 0.8 : 0.9 })));
  return results.map(r => (r.status === 'fulfilled' ? r.value : ''));
}

/**
 * The AI's image asset based on an image in the chat (image-to-image, keeps the original's look):
 * refine = the same design cleaned up, from a few views; variations = new forms developed from it.
 */
export async function sketchesFromImage(imageUrl, items, mode, opts) {
  const strength = mode === 'refine' ? 0.72 : 0.88;
  const results = await Promise.allSettled(items.map(item =>
    generateImage(`${item.prompt}. ${CLEAN}`, { ...opts, imageUrl, strength })));
  return results.map(r => (r.status === 'fulfilled' ? r.value : ''));
}

/** A sketch or photo -> one clean product render of the same object (the input for image-to-3D). */
export async function renderFromImage(image, description, opts) {
  return generateImage(`${REFINE_STYLES[1]}, plain white background, whole object visible. The object: ${description}`, { ...opts, imageUrl: image, strength: 0.75 });
}
