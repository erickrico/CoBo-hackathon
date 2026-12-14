const paths = {
  caja: '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M8 7h8M8 11h2m4 0h2m-8 4h2m4 0h2"/>',
  productos: '<path d="m12 3 9 5-9 5-9-5 9-5Zm9 5v8l-9 5-9-5V8m9 5v8"/>',
  ventas: '<path d="M6 3h12v18l-3-2-3 2-3-2-3 2V3Zm3 5h6m-6 4h6"/>',
  ajustes: '<circle cx="12" cy="12" r="3"/><path d="M12 3v2m0 14v2M3 12h2m14 0h2M5.6 5.6 7 7m10 10 1.4 1.4m0-12.8L17 7M7 17l-1.4 1.4"/><circle cx="12" cy="12" r="7"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  search: '<circle cx="11" cy="11" r="6"/><path d="m16 16 4 4"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 1 1 8 0v3"/>',
  bank: '<path d="m3 9 9-5 9 5H3Zm2 10h14m-13-8v5m6-5v5m6-5v5"/>',
  shirt: '<path d="m8 4-5 3 2 5 3-1v9h8v-9l3 1 2-5-5-3c-1 3-7 3-8 0Z"/>',
  bag: '<path d="M5 9h14l2 12H3L5 9Zm4 0V6a3 3 0 0 1 6 0v3"/>',
  hat: '<path d="M4 15a8 8 0 0 1 16 0l2 3c-9 2-15 2-20 0l2-3Zm0 0h16m-8-8v8"/>',
  jacket: '<path d="m8 4-5 3-1 12h4l1-7v8h10v-8l1 7h4L21 7l-5-3-4 4-4-4Zm4 4v12M8 4l-1 8 5-4 5 4-1-8"/>',
  check: '<path d="m5 12 5 5 9-10"/>',
  bolt: '<path d="m13 2-8 12h6l-1 8 9-12h-6l1-8Z"/>'
};

export function icon(name, size = 20) {
  return `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">${paths[name]}</svg>`;
}
