import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props { children: ReactNode }
interface State { error: Error | null }

/**
 * A runtime error inside one route must not blank the whole application. This
 * boundary keeps the header, navigation and footer usable and offers a retry
 * that re-mounts the failed page.
 */
export class AppErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // Keep the details in the console for support while the UI stays calm.
    console.error('Route failed to render', error, info.componentStack);
  }

  reset = (): void => this.setState({ error: null });

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="container section">
        <div className="card" role="alert">
          <h1 style={{ fontSize: 'clamp(1.6rem, 3vw, 2.2rem)' }}>This page could not be displayed</h1>
          <p className="soft">
            Something unexpected happened while rendering this screen. Your account, games and wallet are unaffected —
            nothing was sent to the server by this error.
          </p>
          <p className="small mono muted" style={{ overflowWrap: 'anywhere' }}>{error.message}</p>
          <div className="row-wrap">
            <button className="btn btn-primary" type="button" onClick={this.reset}>Try again</button>
            <button className="btn" type="button" onClick={() => window.location.reload()}>Reload the page</button>
          </div>
        </div>
      </div>
    );
  }
}
