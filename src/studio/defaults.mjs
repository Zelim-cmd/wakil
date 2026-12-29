// Настройки Студии по умолчанию (data/config.json → studio). Без импортов: их читает и config.mjs.

export const VOICE_DEFAULTS = {
  provider: 'elevenlabs',          // gemini | elevenlabs | openai | system
  tone: 'Тепло, спокойно и уважительно, как опытный гид по Мекке и Медине. Без спешки, с паузами после важного.',
  dictionary: 'Swissôtel = Свиссотель\nMakkah = Мекка\nMadinah = Медина\nHaram = Харам',
  gemini: { voice: 'Charon', model: 'gemini-3.8-flash-tts' },   // ключ общий, из «Подключения → ИИ»
  elevenlabs: { apiKey: '', model: 'auto', voiceId: '', voiceName: '', stability: 0.5, similarity: 0.75, style: 0.25, speed: 1.0, speakerBoost: true, tags: true },
  openai: { apiKey: '', model: 'gpt-4o-mini-tts', voice: 'coral', speed: 1.0 },
  system: { voice: '', rate: 180 },
  presets: [],                     // сохранённые наборы голоса: [{ id, name, voice: {...} }]
};

export const SUB_DEFAULTS = {
  enabled: true,
  preset: 'highlight',             // highlight — текущее слово цветом; karaoke — заливка по словам; plain — фразами; box — фразами на плашке
  font: 'Montserrat ExtraBold',    // Montserrat Bold | Montserrat ExtraBold | Montserrat Black
  size: 80, color: '#FFFFFF', highlight: '#FFD43B', outline: '#000000', outlineWidth: 6, shadow: 2,
  position: 'bottom', margin: 24,  // отступ снизу в % высоты: ниже 20% субтитры закроет подпись Instagram
  uppercase: true, perLine: 3,
  boxColor: '#000000', hookColor: '#FFFFFF', hookBox: '#0F766E',
};

export const VIDEO_DEFAULTS = {
  length: 'auto',                  // auto | 15 | 30 | 45 | 60 | 90 (секунд)
  fill: 'auto',                    // auto — вертикальное по кадру, горизонтальное на размытом фоне | crop | blur
  transition: 'fade',              // cut | fade | slide | zoom | dissolve | mix
  transitionSec: 0.35,
  motion: true,                    // плавное приближение / проезд по фото
  color: true,                     // чуть ярче и сочнее цвета
  origVolume: 25,                  // оригинальный звук видео под голосом, %
  origVolumeNoVoice: 100,          // там, где голоса нет, %
  outroSec: 2.5,
  outroText: '',                   // постоянная концовка, например «Пишите в Direct «УМРА»» (пусто — придумает ИИ)
  music: { enabled: false, volume: 12, file: '' },
  logo: { file: '', position: 'top-right', size: 16, opacity: 90 },
};

export const CONTENT_DEFAULTS = {
  language: 'ru',
  about: '',                       // о чём аккаунт и для кого
  style: 'Коротко и живо, как говорит человек. Первые 2 секунды — цепляющий вопрос или обещание. Без канцелярита и громких слов.',
  cta: 'Пишите в Direct — подберём отель под ваши даты',
  hashtags: '#умра #хадж #мекка #медина #отельмекка',
  rules: 'Уважительно к Каабе, Харамам и паломникам: без шуток о религии. Не обещать того, чего нет в материалах.',
  prices: true,                    // можно называть цены из карточек отелей (только с непрошедшей датой)
};

export const PUBLISH_DEFAULTS = {
  mode: 'approve',                 // approve — каждый ролик сначала вам на одобрение | auto — готовые сразу в очередь
  times: '10:00, 19:00',           // когда публиковать из очереди (по часовому поясу компании)
  maxPerDay: 2,
  shareToFeed: true,               // показывать ролик и в ленте профиля
  aiLabel: true,                   // отметка Instagram «создано с помощью ИИ» (озвучка — ИИ)
  keepDays: 30,                    // через сколько дней после публикации удалять исходники
};

export function studioDefaults() {
  return {
    enabled: false,
    telegram: { token: '', ownerChatId: '', ownerName: '', botUsername: '', bindCode: '' },
    voice: structuredClone(VOICE_DEFAULTS),
    subtitles: { ...SUB_DEFAULTS },
    video: structuredClone(VIDEO_DEFAULTS),
    content: { ...CONTENT_DEFAULTS },
    publish: { ...PUBLISH_DEFAULTS },
  };
}
