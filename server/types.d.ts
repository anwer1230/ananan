declare module 'arabic-persian-reshaper' {
  const reshaper: {
    ArabicShaper: {
      convertArabic: (text: string) => string;
      convertArabicBack: (text: string) => string;
    };
    PersianShaper: {
      convertArabic: (text: string) => string;
    };
  };
  export default reshaper;
}
