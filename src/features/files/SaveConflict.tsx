import { useEffect, useRef, useState } from 'react';
import { showModalHeld } from '../../shared/held-turns.ts';
import { t } from '../../shared/i18n';
import type { Choice, Question } from './save-conflict.ts';

// Asked when a file was changed or deleted elsewhere under unsaved text. Neither side is preset: the focus is on 取消, and Esc cancels.
export function SaveConflict({ name, question, onAnswer, onCopy }: {
  name: string; question: Question; onAnswer: (choice: Choice) => void; onCopy: () => Promise<boolean>;
}) {
  const dialog = useRef<HTMLDialogElement>(null), [copied, setCopied] = useState(false);
  useEffect(() => showModalHeld(dialog.current), []);
  // A modal dialog keeps the rest of the page inert while it is open, so it closes before the editor takes the focus back.
  const answer = (choice: Choice) => { dialog.current?.close(); onAnswer(choice); };
  const { state, whole, again } = question, missing = state === 'missing';
  return <dialog ref={dialog} className="settings-dialog save-conflict" aria-labelledby="save-conflict-title" onCancel={event => { event.preventDefault(); answer('cancel'); }}>
    <div className="dialog-content">
      <div className="dialog-heading"><h2 id="save-conflict-title">{missing ? t('“{name}”已被删除或改名', { name }) : t('“{name}”已被其他程序修改', { name })}</h2></div>
      {again && <p role="alert">{again === 'unsure' ? t('刚才连接中断过，不能确定有没有写进去，现在磁盘上是另一份内容。请再选一次。') : t('刚才选择的时候，磁盘上的文件又变了，所以什么都没有写。请再选一次。')}</p>}
      <p>{missing ? t('编辑器里还有你没保存的修改，但磁盘上已经没有这个文件。') : t('编辑器里还有你没保存的修改，磁盘上的文件也变了。要保留哪一份？')}</p>
      <p className="save-conflict-note">{whole ? missing ? t('放弃的修改会保留 30 天，可以用文件上方的“恢复”按钮找回。') : t('没选的那一份会保留 30 天，可以用文件上方的“恢复”按钮找回。')
        : t('这个文件较大，编辑器里只有其中一段，不能用它替换整个文件。请先复制你的修改：放弃之后找不回来。')}</p>
      <div className="save-conflict-actions">
        <button type="button" className="button secondary" onClick={() => answer('cancel')}>{t('取消')}</button>
        {!whole && <button type="button" className="button secondary" onClick={() => void onCopy().then(setCopied)}>{copied ? t('已复制') : t('复制我的修改')}</button>}
        <button type="button" className="button secondary" onClick={() => answer('disk')}>{missing ? t('放弃我的修改') : t('用磁盘上的版本')}</button>
        {whole && <button type="button" className="button secondary" onClick={() => answer('mine')}>{missing ? t('重新建立文件') : t('用我的内容覆盖')}</button>}
      </div>
    </div>
  </dialog>;
}
