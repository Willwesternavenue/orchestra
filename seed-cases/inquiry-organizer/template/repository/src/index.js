export function registerInquiry(inquiry) {
  return { ...inquiry, status: 'NEW' };
}
