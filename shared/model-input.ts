/** Use native capability metadata, never guess vision support from a model name. */
export function supportsImageInput(model: unknown): boolean {
  if (!model || typeof model !== 'object') return false;
  const input = (model as { input?: unknown }).input;
  return Array.isArray(input) && input.includes('image');
}

export const IMAGE_INPUT_ERROR = '当前模型未声明支持图片输入，消息尚未发送。请选择标有「支持图片」的模型；若接口确认支持看图，请在 models.json 中为该模型配置 input: ["text", "image"]。';
