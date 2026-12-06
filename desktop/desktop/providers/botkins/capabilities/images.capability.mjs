import { defineCapability } from './index.mjs';
import { capImages, createImageCapState, MAX_IMAGES } from '../../pi/extension-shared.mjs';
export const imagesFor = m => m.images ?? m.attachments?.filter(a => a.type === 'image' && a.data && a.mimeType);
export default defineCapability({
  id: 'images',
  extension(pi) {
    const state = createImageCapState();
    pi.on('context', e => {
      const messages = capImages(e.messages, MAX_IMAGES, { state });
      if (messages) return { messages };
    });
  },
});
