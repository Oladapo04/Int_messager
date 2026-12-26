import { Image as ImageIcon } from "lucide-react";

// The status that a direct message answers, shown above the message text.
export default function StatusQuote({ quote, currentProfileId }) {
  const ownerIsMe = String(quote.ownerProfileId || "") === String(currentProfileId || "");
  const isPhoto = quote.type === "image" && !quote.isDeleted;

  return (
    <div className="wa-reply-card r-status-quote">
      <div className="r-status-quote-copy">
        <div className="wa-reply-sender">{ownerIsMe ? "You" : quote.ownerName || "User"} · Status</div>
        <div className="r-status-quote-text">
          {isPhoto ? <ImageIcon size={14} aria-hidden="true" /> : null}
          <span>{quote.isDeleted ? "This status was deleted" : quote.text || "Photo"}</span>
        </div>
      </div>
      {isPhoto && quote.mediaUrl ? <img src={quote.mediaUrl} alt="" /> : null}
    </div>
  );
}
