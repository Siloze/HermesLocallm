declare module 'docx-preview' {
  export function renderAsync(
    data: ArrayBuffer,
    container: HTMLElement,
    styleContainer?: HTMLElement,
    options?: Record<string, unknown>,
  ): Promise<void>;
}
