import { defineCapability } from './index.mjs';
import { capImages } from '../../pi/extension-shared.mjs';
export const imagesFor = m => m.images ?? m.attachments?.filter(a => a.type === 'image' && a.data && a.mimeType);
export default defineCapability({id:'images', extension(pi) { pi.on('context',e => {const messages = capImages(e.messages); if (messages) return {messages};}); }});
