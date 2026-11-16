declare module 'qrcode' {
  /** Only the main-process PNG renderer is used. */
  function toDataURL(text: string, options: { errorCorrectionLevel: 'M'; width: number; margin: number }): Promise<string>
  export default { toDataURL }
}
