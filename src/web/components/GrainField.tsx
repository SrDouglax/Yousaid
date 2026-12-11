import React from 'react';
import { cx } from './ui.js';

/** Fundo granulado do Consultar: o grão cinza só aparece em manchas que vagam devagar pela tela */
export const GrainField: React.FC<{ visible: boolean }> = ({ visible }) => (
  <div aria-hidden className={cx('grain-field', !visible && 'grain-field-hidden')} />
);
