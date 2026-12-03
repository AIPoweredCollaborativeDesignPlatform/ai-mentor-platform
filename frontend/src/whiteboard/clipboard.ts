/**
 * Copied whiteboard objects, shared by every board in this tab (copy on one board, paste on another).
 * The system clipboard only gets a marker text, so a later copy of an image or text elsewhere wins on paste.
 */
export interface BoardClip {
  marker: string;
  /** Absolute fabric JSON of the copied top-level objects, lowest first */
  items: { z: number; fabric: Record<string, any> }[];
  /** Pastes so far, for the cascading offset */
  pastes: number;
}

let clip: BoardClip | null = null;

export const MARKER_PREFIX = 'ai-mentor-board-objects:';

export function setClip(items: BoardClip['items']): string {
  const marker = `${MARKER_PREFIX}${Date.now().toString(36)}`;
  clip = { marker, items, pastes: 0 };
  return marker;
}

/** The copied objects if the system clipboard still holds our marker (nothing else was copied since). */
export function clipFor(text: string): BoardClip | null {
  return clip && text === clip.marker ? clip : null;
}
