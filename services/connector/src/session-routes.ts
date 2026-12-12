import type { Binding } from './spool.js';

// 网关帧只携带所在档案的会话 ID，命令则用话题 ID。两套索引必须同步切换。
export class SessionRoutes<T extends { binding: Binding }> {
  readonly #topics = new Map<string, T>();
  readonly #profiles = new Map<string, Map<string, T>>();

  get(topicId: string) {
    return this.#topics.get(topicId);
  }

  lookup(profile: string, sessionId: unknown) {
    if (typeof sessionId === 'string') return this.#profiles.get(profile)?.get(sessionId);
  }

  set(session: T) {
    const { topicId, profileRef, sessionId } = session.binding;
    const owner = this.lookup(profileRef, sessionId);
    if (owner && owner.binding.topicId !== topicId) throw new Error('Hermes 会话已绑定到其他话题');
    this.delete(topicId);
    const profile = this.#profiles.get(profileRef) ?? new Map<string, T>();
    profile.set(sessionId, session);
    this.#profiles.set(profileRef, profile);
    this.#topics.set(topicId, session);
  }

  delete(topicId: string) {
    const binding = this.#topics.get(topicId)?.binding;
    if (!binding) return;
    this.#topics.delete(topicId);
    const profile = this.#profiles.get(binding.profileRef);
    profile?.delete(binding.sessionId);
    if (!profile?.size) this.#profiles.delete(binding.profileRef);
  }

  deleteProfile(ref: string) {
    const profile = this.#profiles.get(ref);
    if (!profile) return;
    for (const session of profile.values()) this.#topics.delete(session.binding.topicId);
    this.#profiles.delete(ref);
  }

  clear() {
    this.#profiles.clear();
    this.#topics.clear();
  }
}
