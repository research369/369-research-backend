import { z } from "zod";

export const channelId = z.enum(["youtube", "whatsapp"]);
type Channel = z.infer<typeof channelId>;

const channels = {
  youtube: {
    title: "369 Research YouTube Kanal",
    url: "https://www.youtube.com/@369Research",
    icon: '<path fill="currentColor" d="M22 7.1a2.8 2.8 0 0 0-2-2C18.3 4.6 12 4.6 12 4.6s-6.3 0-8 .5a2.8 2.8 0 0 0-2 2A29 29 0 0 0 1.5 12c0 1.7.2 3.3.5 4.9a2.8 2.8 0 0 0 2 2c1.7.5 8 .5 8 .5s6.3 0 8-.5a2.8 2.8 0 0 0 2-2c.3-1.6.5-3.2.5-4.9s-.2-3.3-.5-4.9Z"/><path fill="white" d="m10 8.5 6 3.5-6 3.5Z"/>',
  },
  whatsapp: {
    title: "369 Research WhatsApp-Kanal",
    url: "https://whatsapp.com/channel/0029VbCjCg73rZZbFb5d8A11",
    icon: '<path fill="none" stroke="currentColor" stroke-width="1.8" d="M3.3 20.6 4.6 16A9 9 0 1 1 8 19.6Z"/><path fill="currentColor" d="M8.2 6.8c-.7 0-1.4 1-1.4 2.1 0 2.6 3.8 7.1 7.7 7.8 1.3.2 2.6-.6 2.8-1.6l.1-.9-2.7-1.3-1 1.1c-1.8-.7-3.2-2-4-3.7l.9-1.1-.9-2.3Z"/>',
  },
} as const;

export function channelLinks(hidden: readonly Channel[] = [], preview = false) {
  const links = channelId.options.filter(id => preview || !hidden.includes(id)).map(id => {
    const {title, url, icon} = channels[id];
    const label = `<span class="channel-icon"><svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg></span><span>${title}</span><span class="channel-arrow" aria-hidden="true">↗</span>`;
    // The preview stays inside the editor. Only the public card opens external links.
    const attrs = `class="channel-link ${id}" data-channel="${id}"`;
    return preview ? `<span ${attrs}${hidden.includes(id) ? " hidden" : ""}>${label}</span>`
      : `<a ${attrs} href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });
  return links.length ? `<div class="channel-links" data-channel-links${preview && hidden.length === 2 ? " hidden" : ""}>${links.join("")}</div>` : "";
}
