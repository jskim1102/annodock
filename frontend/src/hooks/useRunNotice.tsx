import { useEffect, useState } from "react";

import { dismissWorkspaceMessage } from "../store/workspace";

export function useRunNotice() {
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!message) return;
    // A previous workspace switch uses the same corner.
    dismissWorkspaceMessage();
    const timer = window.setTimeout(() => setMessage(null), 3000);
    return () => window.clearTimeout(timer);
  }, [message]);

  const notice = message && (
    <div className="toast workspace-toast" role="status">
      {message}
      <button type="button" className="toast-action" onClick={() => setMessage(null)}>닫기</button>
    </div>
  );
  return [notice, setMessage] as const;
}
