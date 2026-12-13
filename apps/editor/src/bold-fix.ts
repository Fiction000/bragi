import { Extension } from '@tiptap/core';
import { closeHistory } from '@tiptap/pm/history';
import type { Node } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { boldBoundaries, type BoldBoundary } from './bold-boundary.mjs';
import { t } from './i18n';

const key = new PluginKey<DecorationSet>('boldBoundaries');

function decorations(doc: Node) {
  const found: Decoration[] = [];
  doc.descendants((node, pos, parent) => {
    if (!node.isText || parent?.type.name !== 'paragraph' || parent.attrs.escapedStars || node.marks.length) return;
    for (const span of boldBoundaries(node.text!)) {
      found.push(Decoration.inline(pos + span.from, pos + span.to, {
        class: 'bold-boundary', tabindex: '0', role: 'button', title: t('toolbar.fixBold'),
      }, span));
    }
  });
  return DecorationSet.create(doc, found);
}

export const boldFix = (canEdit: () => boolean) => Extension.create({
  name: 'boldFix',
  addProseMirrorPlugins() {
    return [new Plugin<DecorationSet>({
      key,
      state: {
        init: (_, state) => decorations(state.doc),
        apply: (tr, previous) => tr.docChanged ? decorations(tr.doc) : previous,
      },
      props: { decorations: state => key.getState(state) },
      view(view) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'bold-fix';
        button.popover = 'auto';
        document.body.append(button);
        const hide = () => {
          if (button.matches(':popover-open')) button.hidePopover();
        };
        function dismiss(event: KeyboardEvent) {
          if (event.isComposing || event.key !== 'Escape' || !button.matches(':popover-open')) return;
          event.preventDefault();
          event.stopPropagation();
          hide();
          view.focus();
        }
        function open(event: MouseEvent | KeyboardEvent) {
          const keyboard = event instanceof KeyboardEvent;
          if (keyboard && (event.key !== 'Enter' && event.key !== ' ' || event.isComposing)) return;
          const target = event.target instanceof Element && event.target.closest('.bold-boundary');
          if (!target || !canEdit() || !view.editable || (!keyboard && !window.getSelection()?.isCollapsed)) return;
          const pos = view.posAtDOM(target, 0);
          const { doc, schema } = view.state;
          const match = key.getState(view.state)?.find(pos, pos)[0];
          if (!match) return;
          event.preventDefault();
          if (keyboard) event.stopPropagation();
          const { from, to } = match;
          const { inner, left, right } = match.spec as BoldBoundary;
          button.textContent = t('toolbar.fixBold');
          button.onclick = () => {
            hide();
            if (doc !== view.state.doc || !view.editable || !canEdit()) return;
            const nodes = [schema.text(inner, [schema.marks.bold.create()])];
            if (left) nodes.unshift(schema.text(' '));
            if (right) nodes.push(schema.text(' '));
            view.dispatch(closeHistory(view.state.tr).replaceWith(from, to, nodes));
            view.focus();
          };
          const rect = target.getBoundingClientRect();
          button.showPopover();
          button.style.left = `${Math.max(8, Math.min(rect.left, innerWidth - button.offsetWidth - 8))}px`;
          const above = rect.top - button.offsetHeight - 5;
          const header = document.querySelector('.top')?.getBoundingClientRect().bottom ?? 0;
          button.style.top = `${above > header ? above : rect.bottom + 5}px`;
          if (keyboard) button.focus();
        }
        view.dom.addEventListener('click', open);
        view.dom.addEventListener('keydown', open, true);
        window.addEventListener('keydown', dismiss, true);
        window.addEventListener('scroll', hide, true);
        window.addEventListener('resize', hide);
        return {
          update(current, previous) {
            if (previous.doc !== current.state.doc || !current.state.selection.empty && !previous.selection.eq(current.state.selection)) hide();
          },
          destroy() {
            view.dom.removeEventListener('click', open);
            view.dom.removeEventListener('keydown', open, true);
            window.removeEventListener('keydown', dismiss, true);
            window.removeEventListener('scroll', hide, true);
            window.removeEventListener('resize', hide);
            button.remove();
          },
        };
      },
    })];
  },
});
