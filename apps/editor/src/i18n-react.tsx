import { Fragment, type ReactNode } from 'react';
import { t, type MessageKey } from './i18n';

// A message with a piece of markup in it: `<T k="..." parts={{ link: <a>..</a> }} />` fills `{link}` with the element,
// so word order stays the translator's choice.
export function T({ k, parts }: { k: MessageKey; parts: Record<string, ReactNode> }) {
  return <>{t(k).split(/(\{\w+\})/).map((piece, index) => {
    const name = /^\{(\w+)\}$/.exec(piece)?.[1];
    return name && name in parts ? <Fragment key={index}>{parts[name]}</Fragment> : piece;
  })}</>;
}
