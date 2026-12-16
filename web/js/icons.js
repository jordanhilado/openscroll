// SPDX-License-Identifier: MIT OR Apache-2.0
// Line icons on a 16 px grid, drawn for OpenScroll.

const PATHS = {
  undo: 'M5 3 2 6l3 3M2.5 6H10a4 4 0 0 1 0 8H6',
  redo: 'm11 3 3 3-3 3M13.5 6H6a4 4 0 0 0 0 8h4',
  plus: 'M8 3v10M3 8h10',
  minus: 'M3 8h10',
  close: 'm4 4 8 8M12 4l-8 8',
  copy: 'M6 6h7v7H6zM10 6V3H3v7h3',
  trash: 'M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5 5 13h6l.5-8.5M7 7v4M9 7v4',
  lock: 'M4 7.5h8V13H4zM5.5 7.5V5a2.5 2.5 0 0 1 5 0v2.5',
  unlock: 'M4 7.5h8V13H4zM5.5 7.5V5a2.5 2.5 0 0 1 4.8-1',
  eye: 'M1.5 8S4 3.8 8 3.8 14.5 8 14.5 8 12 12.2 8 12.2 1.5 8 1.5 8zM8 6.2a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 0 0 0-3.6z',
  hidden: 'M2 2l12 12M6 4.1A6 6 0 0 1 8 3.8c4 0 6.5 4.2 6.5 4.2a12 12 0 0 1-1.8 2.2M4 5.3A12 12 0 0 0 1.5 8S4 12.2 8 12.2a6 6 0 0 0 2.7-.6',
  play: 'M5 3v10l8-5z',
  pause: 'M5 3v10M11 3v10',
  media: 'M2 3h12v10H2zM2 11l3.5-3.5 3 3L11 8l3 3M6 5.8a.6.6 0 1 0 0 .01',
  layouts: 'M2 3h12v10H2zM8 3v10M8 8h6',
  text: 'M3 5V3h10v2M8 3v10M6 13h4',
  shapes: 'M2.5 8.5h5v5h-5zM11 2.5a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  layers: 'm8 2 6 3.5L8 9 2 5.5zM2 8.5 8 12l6-3.5M2 11.5 8 15l6-3.5',
  alignLeft: 'M2.5 2v12M5 4.5h8v2.5H5zM5 9.5h5V12H5z',
  alignCenterX: 'M8 2v12M3.5 4.5h9v2.5h-9zM5.5 9.5h5V12h-5z',
  alignRight: 'M13.5 2v12M3 4.5h8v2.5H3zM6 9.5h5V12H6z',
  alignTop: 'M2 2.5h12M4.5 5H7v8H4.5zM9.5 5H12v5H9.5z',
  alignCenterY: 'M2 8h12M4.5 3.5H7v9H4.5zM9.5 5.5H12v5H9.5z',
  alignBottom: 'M2 13.5h12M4.5 3H7v8H4.5zM9.5 6H12v5H9.5z',
  distributeX: 'M2.5 2v12M13.5 2v12M6.5 4.5h3v7h-3z',
  distributeY: 'M2 2.5h12M2 13.5h12M4.5 6.5h7v3h-7z',
  textLeft: 'M2 4h12M2 8h7M2 12h10',
  textCenter: 'M2 4h12M4.5 8h7M3 12h10',
  textRight: 'M2 4h12M7 8h7M4 12h10',
  flipX: 'M8 2v12M6 4.5 2 11.5h4zM10 4.5l4 7h-4z',
  flipY: 'M2 8h12M4.5 6l7-4v4zM4.5 10l7 4v-4z',
  turn: 'M12.5 8A4.5 4.5 0 1 1 8 3.5h3M9 1.5l2 2-2 2',
  volume: 'M2 6h2.5L8 3v10L4.5 10H2zM10.5 5.5a3.5 3.5 0 0 1 0 5M12.5 3.5a6.3 6.3 0 0 1 0 9',
  muted: 'M2 6h2.5L8 3v10L4.5 10H2zM11 6l3.5 4M14.5 6 11 10',
  phone: 'M4.5 1.5h7v13h-7zM7 12.5h2',
  export: 'M8 10V2M5 5l3-3 3 3M2.5 9.5v4h11v-4',
  more: 'M3.5 8h.01M8 8h.01M12.5 8h.01',
  chevron: 'm4 6 4 4 4-4',
  folder: 'M1.5 3.5h5L8 5h6.5v8h-13z',
  refresh: 'M13 8a5 5 0 1 1-1.5-3.6M13 2v3h-3',
  front: 'M5.5 5.5h8v8h-8zM2.5 10V2.5H10',
  back: 'M2.5 2.5h8v8h-8zM13.5 6v7.5H6',
  guides: 'M2 2h12v12H2zM5 2v12M2 11h12',
  fit: 'M2 5.5V2h3.5M10.5 2H14v3.5M14 10.5V14h-3.5M5.5 14H2v-3.5',
};

export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('class', `icon icon-${name}`);
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', PATHS[name]);
  svg.append(path);
  return svg;
}
