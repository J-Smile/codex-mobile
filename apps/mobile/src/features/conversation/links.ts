import { relayAccount, relayDesktop } from '../../transport.ts';

export const conversationParams = (url: URL) => relayDesktop() ? new URLSearchParams(url.hash.slice(1)) : url.searchParams;

export function relayLinkAccountError(url: URL, account = relayAccount()) {
  if (!account || !url.searchParams.get('desktop')) return '';
  const linkedAccount = new URLSearchParams(url.hash.slice(1)).get('account');
  return linkedAccount && linkedAccount !== account ? '这条链接属于另一个账号，请切回对应账号后打开。' : '';
}

export function readConversationLink(url: URL, onError: (message: string) => void) {
  const error = relayLinkAccountError(url);
  if (!error) return conversationParams(url);
  onError(error);
}

export function setConversationAddress(url: URL, threadId: string, projectId: string, newChat = false) {
  const params = conversationParams(url);
  for (const [key, value] of [['thread', threadId], ['project', projectId], ['new', newChat ? '1' : '']]) {
    if (value) params.set(key, value);
    else params.delete(key);
  }
  if (relayDesktop()) {
    if (params.has('account')) params.set('account', relayAccount());
    url.hash = params.toString();
  }
}

export function conversationLink(threadId: string) {
  const desktop = relayDesktop();
  return (desktop ? '/?desktop=' + desktop + '#thread=' : '/?thread=') + encodeURIComponent(threadId);
}
