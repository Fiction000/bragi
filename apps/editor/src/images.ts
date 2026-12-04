import type { Editor } from '@tiptap/react';
import { Extension } from '@tiptap/core';
import { Plugin, PluginKey, type Transaction } from '@tiptap/pm/state';
import { ReplaceAroundStep } from '@tiptap/pm/transform';
import { canMutateAt } from './mutation-guard.mjs';
import { t } from './i18n';

const MAX_SIDE = 2400;
const MAX_BYTES = 4 * 1024 * 1024;
const RASTER = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

export const imageFiles = (list: FileList | File[] | null | undefined) => [...(list ?? [])].filter(file => file.type.startsWith('image/') && file.type !== 'image/svg+xml');

const toBlob = (canvas: HTMLCanvasElement, type: string, quality?: number) => new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error(t('image.convertFailed')))), type, quality));

// Re-encode through a canvas: phone photos shrink to a sane size and lose EXIF (including GPS) before they leave
// the device. GIFs keep their frames, so they pass through as they are.
export async function prepareImage(file: File): Promise<Blob> {
  if (file.type === 'image/gif') {
    if (file.size > MAX_BYTES) throw new Error(t('image.gifTooLarge'));
    return file;
  }
  let bitmap: ImageBitmap;
  try { bitmap = await createImageBitmap(file); } catch { throw new Error(t('image.unreadable')); }
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext('2d')?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  let blob = await toBlob(canvas, file.type === 'image/png' ? 'image/png' : 'image/jpeg', 0.86);
  if (blob.size > MAX_BYTES) blob = await toBlob(canvas, 'image/jpeg', 0.8);
  if (blob.size > MAX_BYTES || !RASTER.includes(blob.type)) throw new Error(t('image.tooLarge'));
  return blob;
}

const base64 = async (blob: Blob) => {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
};

export async function uploadImage(apiBase: string, targetId: string, file: File): Promise<string> {
  const blob = await prepareImage(file);
  const res = await fetch(`${apiBase}/api/drafts/${encodeURIComponent(targetId)}/assets`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: file.name || 'image', data: await base64(blob) }) });
  if (!res.ok) throw new Error(t(res.status === 409 ? 'image.finished' : res.status === 413 ? 'image.tooLarge' : 'image.saveFailed'));
  return (await res.json()).src;
}

// Follow a position through edits made while an upload is in flight.
export function trackPosition(editor: Editor, pos: number) {
  let current: number | null = pos;
  const onTransaction = ({ transaction }: { transaction: Transaction }) => {
    if (current === null || !transaction.docChanged) return;
    // Step by step: an attribute-only rewrite of the paragraph (ReplaceAroundStep with structure, e.g. the
    // changed-paragraph marker) touches the tokens around the caret without removing it, so only text-removing
    // steps count as deleting the insertion point.
    transaction.steps.forEach((step, index) => {
      if (current === null) return;
      const mapped = transaction.mapping.maps[index].mapResult(current, 1);
      current = mapped.deletedAcross && !(step instanceof ReplaceAroundStep && (step as ReplaceAroundStep & { structure: boolean }).structure) ? null : mapped.pos;
    });
  };
  editor.on('transaction', onTransaction);
  return { get: () => current, stop: () => { editor.off('transaction', onTransaction); } };
}

export function insertImageAt(editor: Editor, pos: number | null, src: string) {
  if (editor.isDestroyed || pos === null || pos > editor.state.doc.content.size || !canMutateAt(editor, pos, pos)) return false;
  // A plain insert: insertContentAt would replace an empty paragraph wholesale and lose other uploads' positions.
  const node = editor.schema.nodes.image.create({ src, alt: '' });
  const $pos = editor.state.doc.resolve(pos);
  if (!$pos.parent.canReplaceWith($pos.index(), $pos.index(), node.type)) return false;
  editor.view.dispatch(editor.state.tr.insert(pos, node));
  // Don't pull focus back from an alt field or dialog the writer moved to while the upload ran.
  const active = document.activeElement;
  if (!active || active === document.body || editor.view.dom.contains(active)) editor.commands.focus();
  return true;
}

// Upload each file and put the images where the writer asked, in order, even if they keep typing meanwhile.
// `alive` turns false once the writer leaves this draft (the editor instance is reused for the next one): from then
// on nothing more is uploaded, inserted or reported, so the old draft's images never land in the new one.
export async function uploadAndInsert(editor: Editor, files: File[], pos: number, upload: (file: File) => Promise<string>, report: (message: string) => void, alive: () => boolean) {
  if (!files.length || !alive() || !canMutateAt(editor, pos, pos)) return;
  const tracked = trackPosition(editor, pos);
  const say = (message: string) => { if (alive()) report(message); };
  try {
    for (const [index, file] of files.entries()) {
      if (!alive()) return;
      say(files.length > 1 ? `${t('image.adding')} ${index + 1}/${files.length}` : t('image.adding'));
      const src = await upload(file);
      if (!alive()) return;
      if (!insertImageAt(editor, tracked.get(), src)) { say(t('image.noPosition')); return; }
    }
    say('');
  } catch (error) {
    say(error instanceof Error ? error.message : t('image.addFailed'));
  } finally { tracked.stop(); }
}

// Paste or drop image files into the text: upload them and insert at the caret / drop point.
export const imageDropExtension = (onFiles: (editor: Editor, files: File[], pos: number) => void) => Extension.create({
  name: 'imageDrop',
  addProseMirrorPlugins() {
    const editor = this.editor as unknown as Editor;
    return [new Plugin({
      key: new PluginKey('imageDrop'),
      props: {
        handlePaste: (view, event) => {
          const files = imageFiles(event.clipboardData?.files);
          if (!files.length) return false;
          event.preventDefault();
          const { from, to } = view.state.selection;
          if (canMutateAt(editor, from, to)) onFiles(editor, files, to);
          return true;
        },
        handleDrop: (view, event) => {
          const files = imageFiles((event as DragEvent).dataTransfer?.files);
          if (!files.length) return false;
          event.preventDefault();
          const at = view.posAtCoords({ left: (event as DragEvent).clientX, top: (event as DragEvent).clientY });
          if (at && canMutateAt(editor, at.pos, at.pos)) onFiles(editor, files, at.pos);
          return true;
        },
      },
    })];
  },
});
