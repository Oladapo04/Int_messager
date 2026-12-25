import { Copy, EllipsisVertical, Forward, Pencil, Pin, Plus, Reply, Star, Trash2 } from "lucide-react";
import { useEffect, useRef } from "react";

const QUICK_REACTIONS = ["❤️", "👍", "😂", "😮", "😢", "🙏"];

export default function MessageActions({ onOpen }) {
  return (
    <span className="v480-message-actions" aria-label="Message actions">
      <button type="button" className="v482-message-menu-trigger" onClick={onOpen} title="Message options" aria-label="Message options"><EllipsisVertical size={16} aria-hidden="true" /></button>
    </span>
  );
}

export function DesktopMessageContextMenu({
  message, mine, isStarred, isPinned, position, onClose, onReact, onReply, onForward,
  onToggleStar, onTogglePin, onEdit, onDeleteForMe, onDeleteForEveryone,
}) {
  const canEdit = mine && message?.type === "text" && !message?.isDeleted;
  const menuRef = useRef(null);
  const style = { left: position?.x ?? 20, top: position?.y ?? 20 };

  useEffect(() => {
    const closeOnEscape = (event) => { if (event.key === "Escape") onClose(); };
    const closeMenu = () => onClose();
    window.addEventListener("keydown", closeOnEscape);
    window.addEventListener("resize", closeMenu);
    window.addEventListener("scroll", closeMenu, true);
    return () => {
      window.removeEventListener("keydown", closeOnEscape);
      window.removeEventListener("resize", closeMenu);
      window.removeEventListener("scroll", closeMenu, true);
    };
  }, [onClose]);

  return (
    <div className="v482-desktop-menu-layer" role="presentation" onMouseDown={onClose}>
      <section ref={menuRef} className="v482-desktop-menu" style={style} role="menu" aria-label="Message options" onMouseDown={(event) => event.stopPropagation()}>
        <div className="v482-desktop-reactions">
          {QUICK_REACTIONS.map((emoji) => (
            <button key={emoji} type="button" onClick={() => onReact(emoji)} aria-label={`React ${emoji}`}>{emoji}</button>
          ))}
          <button type="button" onClick={() => onReact("+")} aria-label="More reactions"><Plus size={20} aria-hidden="true" /></button>
        </div>
        <div className="v482-desktop-actions">
          <button type="button" onClick={onReply}><span><Reply size={18} aria-hidden="true" /></span>Reply</button>
          {canEdit ? <button type="button" onClick={onEdit}><span><Pencil size={18} aria-hidden="true" /></span>Edit</button> : null}
          <button type="button" onClick={() => { navigator.clipboard?.writeText(message?.content || ""); onClose(); }}><span><Copy size={18} aria-hidden="true" /></span>Copy</button>
          <button type="button" onClick={onForward}><span><Forward size={18} aria-hidden="true" /></span>Forward</button>
          <button type="button" onClick={onTogglePin}><span><Pin size={18} aria-hidden="true" /></span>{isPinned ? "Unpin" : "Pin"}</button>
          <button type="button" onClick={onToggleStar}><span><Star size={18} aria-hidden="true" /></span>{isStarred ? "Unstar" : "Star"}</button>
          <div className="v482-menu-divider" />
          <button type="button" className="danger" onClick={onDeleteForMe}><span><Trash2 size={18} aria-hidden="true" /></span>Delete for me</button>
          {mine ? <button type="button" className="danger" onClick={onDeleteForEveryone}><span><Trash2 size={18} aria-hidden="true" /></span>Delete for everyone</button> : null}
        </div>
      </section>
    </div>
  );
}

export function MobileMessageActionSheet({
  message,
  mine,
  isStarred,
  isPinned,
  onClose,
  onReact,
  onReply,
  onForward,
  onToggleStar,
  onTogglePin,
  onEdit,
  onDeleteForMe,
  onDeleteForEveryone,
}) {
  const canEdit = mine && message?.type === "text" && !message?.isDeleted;

  return (
    <div className="v481-action-backdrop" role="presentation" onClick={onClose}>
      <section className="v481-action-sheet" role="dialog" aria-modal="true" aria-label="Message actions" onClick={(event) => event.stopPropagation()}>
        <div className="v481-sheet-handle" />
        <div className="v481-reaction-row">
          {QUICK_REACTIONS.map((emoji) => (
            <button key={emoji} type="button" onClick={() => onReact(emoji)} aria-label={`React ${emoji}`}>{emoji}</button>
          ))}
          <button type="button" className="v481-more-reactions" onClick={() => onReact("+")} aria-label="More reactions" title="More reactions"><Plus size={20} aria-hidden="true" /></button>
        </div>
        <div className="v481-action-list">
          <button type="button" onClick={onReply}><span><Reply size={18} aria-hidden="true" /></span><strong>Reply</strong></button>
          {canEdit ? <button type="button" onClick={onEdit}><span><Pencil size={18} aria-hidden="true" /></span><strong>Edit</strong><small>Only you · 15 min</small></button> : null}
          <button type="button" onClick={() => navigator.clipboard?.writeText(message?.content || "")}><span><Copy size={18} aria-hidden="true" /></span><strong>Copy</strong></button>
          <button type="button" onClick={onForward}><span><Forward size={18} aria-hidden="true" /></span><strong>Forward</strong></button>
          <button type="button" onClick={onToggleStar}><span><Star size={18} aria-hidden="true" /></span><strong>{isStarred ? "Unstar" : "Star"}</strong></button>
          <button type="button" onClick={onTogglePin}><span><Pin size={18} aria-hidden="true" /></span><strong>{isPinned ? "Unpin" : "Pin"}</strong></button>
          <button type="button" className="danger" onClick={onDeleteForMe}><span><Trash2 size={18} aria-hidden="true" /></span><strong>Delete for me</strong></button>
          {mine ? <button type="button" className="danger" onClick={onDeleteForEveryone}><span><Trash2 size={18} aria-hidden="true" /></span><strong>Delete for everyone</strong><small>For everyone · 15 min</small></button> : null}
        </div>
        <button type="button" className="v481-cancel-action" onClick={onClose}>Cancel</button>
      </section>
    </div>
  );
}
