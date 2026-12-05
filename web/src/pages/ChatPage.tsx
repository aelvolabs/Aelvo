import { useWebSocket } from "../hooks/useWebSocket";
import { ChatWorkspace } from "../components/ChatWorkspace";
import { VoicePanel } from "../components/VoicePanel";

export default function ChatPage() {
  const { status, events, lastError, sendMessage, sendCommand, resolveApproval } = useWebSocket();

  return (
    <div className="flex h-full flex-col">
      <VoicePanel events={events} connectionStatus={status} sendCommand={sendCommand} />
      <div className="min-h-0 flex-1">
        <ChatWorkspace
          events={events}
          connectionStatus={status}
          lastError={lastError}
          sendMessage={sendMessage}
          resolveApproval={resolveApproval}
        />
      </div>
    </div>
  );
}
