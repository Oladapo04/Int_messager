import { Component } from "react";

function Contents({ render }) {
  return render();
}

// Without a boundary, React removes the whole page when any part of it fails to
// draw. This keeps the failure to the part it wraps. A new resetKey, such as
// another tab, draws the contents again. Pass a function as the child when the
// contents are written inline, so that errors in them are caught here too and
// not in the component around this one.
export default class ErrorBoundary extends Component {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error, info) {
    console.error("Part of the app could not be shown:", error, info?.componentStack);
  }

  componentDidUpdate(previousProps) {
    if (this.state.failed && previousProps.resetKey !== this.props.resetKey) {
      this.setState({ failed: false });
    }
  }

  render() {
    const { children } = this.props;
    if (!this.state.failed) {
      return typeof children === "function" ? <Contents render={children} /> : children;
    }

    const { title = "This page could not be shown", fullScreen = false, onClose } = this.props;
    return (
      <div className={`r-failed ${fullScreen ? "full-screen" : ""}`} role="alert">
        <strong>{title}</strong>
        <p>Your chats are safe. Try again, or reload the app if it keeps happening.</p>
        <div className="r-failed-actions">
          <button type="button" onClick={() => this.setState({ failed: false })}>Try again</button>
          <button type="button" onClick={() => window.location.reload()}>Reload the app</button>
          {onClose ? <button type="button" onClick={onClose}>Close</button> : null}
        </div>
      </div>
    );
  }
}
