import './Select.css';
import { type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CaretDown, Check } from '@phosphor-icons/react';

export interface SelectOption { value: string; label: ReactNode; disabled?: boolean; description?: ReactNode }

const MENU_GAP = 4, EDGE = 8, MAX_HEIGHT = 280, MAX_WIDTH = 360, WIDE_TRIGGER = 200;

export function selectMenuWidths(triggerWidth: number, windowWidth: number) {
  // A wide trigger (a Settings row's) gives a menu of its own width, so the menu never overhangs it; a narrow one may grow to fit its options.
  const maxWidth = Math.min(triggerWidth >= WIDE_TRIGGER ? triggerWidth : Math.max(triggerWidth, MAX_WIDTH), Math.max(0, windowWidth - EDGE * 2));
  return { minWidth: Math.min(triggerWidth, maxWidth), maxWidth };
}

// Opens downward when every option shows there; else upward when every option shows above; else toward the larger side, scrolling (the menu never scrolls while one side can show it all).
export function selectMenuSide(wanted: number, below: number, above: number) {
  const up = wanted > below && (above >= wanted || above > below);
  return { up, maxHeight: Math.min(MAX_HEIGHT, Math.max(96, up ? above : below)) };
}

export function selectMenuLeft(triggerLeft: number, menuWidth: number, windowWidth: number) {
  return Math.max(EDGE, Math.min(triggerLeft, windowWidth - menuWidth - EDGE));
}

function useMenuPlacement(open: boolean, optionCount: number) {
  const [place, setPlace] = useState<{ left: number; minWidth: number; maxWidth: number; top?: number; bottom?: number; maxHeight: number; side: 'up' | 'down' } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null), menu = useRef<HTMLUListElement>(null);
  // A dialog is in the top layer: the menu must live inside it to be seen.
  const host = trigger.current?.closest('dialog') ?? document.body;

  useLayoutEffect(() => {
    if (!open || !trigger.current || !menu.current) return;
    const box = trigger.current.getBoundingClientRect(), list = menu.current;
    const widths = selectMenuWidths(box.width, innerWidth);
    // Inside a dialog the room below ends at the dialog's bottom edge, so a menu there opens upward instead of running past it.
    const floor = host instanceof HTMLDialogElement ? Math.min(innerHeight, host.getBoundingClientRect().bottom) : innerHeight;
    const room = { below: floor - box.bottom - EDGE - MENU_GAP, above: box.top - EDGE - MENU_GAP };
    // Width first, then height: the wrapped descriptions are as tall as they are at the final width, so the menu is measured there, with no height limit.
    Object.assign(list.style, { minWidth: `${widths.minWidth}px`, maxWidth: `${widths.maxWidth}px`, maxHeight: 'none' });
    const wanted = Math.min(MAX_HEIGHT, list.scrollHeight + 2);
    const { up, maxHeight } = selectMenuSide(wanted, room.below, room.above);
    list.style.maxHeight = `${maxHeight}px`;
    setPlace({ ...widths, left: selectMenuLeft(box.left, list.getBoundingClientRect().width, innerWidth), maxHeight, side: up ? 'up' : 'down',
      ...(up ? { bottom: innerHeight - box.top + MENU_GAP } : { top: box.bottom + MENU_GAP }) });
  }, [open, optionCount]);
  return { place, trigger, menu, host };
}

// A listbox in place of the native <select>, whose pop-up the system draws (its width, corners, shadow and blue highlight are not ours).
// The menu fits its options with the trigger as its minimum width, and flips upward when the window has no room below.
export function Select({ value, options, onChange, onOpen, label, className = '', disabled = false, icon }: {
  value: string; options: SelectOption[]; onChange: (value: string) => void; label: string; className?: string; disabled?: boolean; icon?: ReactNode;
  onOpen?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const { place, trigger, menu, host } = useMenuPlacement(open, options.length);
  const typed = useRef({ text: '', at: 0 });
  const id = useId();
  const optionId = (index: number, part: 'option' | 'label' | 'description') => `${id}-${index}-${part}`;
  const selected = options.findIndex(option => option.value === value);

  const close = (refocus: boolean) => { setOpen(false); if (refocus) trigger.current?.focus(); };
  const openMenu = () => { setActive(Math.max(0, options.findIndex(option => option.value === value && !option.disabled))); setOpen(true); onOpen?.(); };
  const choose = (index: number) => { const option = options[index]; if (!option || option.disabled) return; if (option.value !== value) onChange(option.value); close(true); };
  const step = (from: number, delta: number) => {
    for (let at = from + delta; at >= 0 && at < options.length; at += delta) if (!options[at].disabled) return at;
    return from;
  };

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { const target = event.target as Node; if (!menu.current?.contains(target) && !trigger.current?.contains(target)) setOpen(false); };
    const away = () => setOpen(false);
    document.addEventListener('pointerdown', outside, true);
    addEventListener('resize', away); addEventListener('blur', away);
    return () => { document.removeEventListener('pointerdown', outside, true); removeEventListener('resize', away); removeEventListener('blur', away); };
  }, [open]);

  useEffect(() => { if (open) menu.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' }); }, [open, active, place]);

  const typeAhead = (key: string) => {
    const now = Date.now(), text = (now - typed.current.at > 700 ? '' : typed.current.text) + key.toLowerCase();
    typed.current = { text, at: now };
    const hit = options.findIndex(option => !option.disabled && (typeof option.label === 'string' ? option.label : option.value).toLowerCase().startsWith(text));
    if (hit >= 0) setActive(hit);
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (!open) {
      if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) { event.preventDefault(); openMenu(); }
      return;
    }
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); }
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setActive(at => step(at, event.key === 'ArrowDown' ? 1 : -1)); }
    else if (event.key === 'Home' || event.key === 'End') { event.preventDefault(); setActive(event.key === 'Home' ? step(-1, 1) : step(options.length, -1)); }
    else if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); choose(active); }
    else if (event.key === 'Tab') setOpen(false);
    else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) typeAhead(event.key);
  };

  return <>
    <button type="button" ref={trigger} className={`select-trigger ${className}`} role="combobox" aria-label={label} aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? id : undefined}
      aria-activedescendant={open && options[active] ? optionId(active, 'option') : undefined}
      disabled={disabled} data-value={value} onClick={() => open ? close(false) : openMenu()} onKeyDown={onKeyDown}>
      {icon}<span className="select-value" title={typeof options[selected]?.label === 'string' ? options[selected].label : undefined}>{options[selected]?.label ?? ''}</span><CaretDown size={12} aria-hidden="true" />
    </button>
    {open && createPortal(<ul ref={menu} id={id} role="listbox" aria-label={label} className="select-menu" data-side={place?.side}
      style={{ left: place?.left, width: 'max-content', minWidth: place?.minWidth, maxWidth: place?.maxWidth, top: place?.top, bottom: place?.bottom, maxHeight: place?.maxHeight, visibility: place ? undefined : 'hidden' }}>
      {options.map((option, index) => <li key={option.value} id={optionId(index, 'option')} role="option" aria-selected={index === selected} aria-disabled={option.disabled || undefined}
        data-described={option.description ? true : undefined} aria-labelledby={option.description ? optionId(index, 'label') : undefined}
        aria-describedby={option.description ? optionId(index, 'description') : undefined} data-value={option.value} data-active={index === active}
        title={typeof option.label === 'string' ? [option.label, typeof option.description === 'string' ? option.description : ''].filter(Boolean).join(String.fromCharCode(10)) : undefined}
        onPointerEnter={() => !option.disabled && setActive(index)} onPointerDown={event => event.preventDefault()} onClick={() => choose(index)}>{option.description
          ? <span className="select-option-text"><span className="select-option-label" id={optionId(index, 'label')}>{option.label}</span><span className="select-option-description" id={optionId(index, 'description')}>{option.description}</span></span>
          : <span className="select-option-label">{option.label}</span>}<span className="select-option-mark" aria-hidden="true">{index === selected && <Check size={14} weight="bold" />}</span></li>)}
    </ul>, host)}
  </>;
}
