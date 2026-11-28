import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pause, Play } from '../utils/icons';
import { useAmbientVideo } from '../hooks/useAmbientVideo';
import { useNavigation } from '../navigation/NavigationContext';
import { settle } from '../animations/registry';
import { publicTourQuickFacts } from '../data/organicContent';
import { bookingConversionCopy } from '../data/bookingConversion';
import { hanukkahTourCopy } from '../data/hanukkahTour';

// Hero v2 (board 7): one silent loop of five chapters from Chilik's own footage, full-bleed. The left two thirds stay
// clear; a veil darkens the right third, where the copy sits. The footage carries the scene.
const AMBIENT = {
  webm: '/media/hero/bnei-brak-sequence.webm',
  mp4: '/media/hero/bnei-brak-sequence.mp4',
  phoneWebm: '/media/hero/bnei-brak-sequence-phone.webm',
  phoneMp4: '/media/hero/bnei-brak-sequence-phone.mp4',
  poster: '/media/hero/bnei-brak-sequence-poster.webp',
  phonePoster: '/media/hero/bnei-brak-sequence-phone-poster.webp',
};
// Chapter starts in the loop (seconds), from the media build (public/media/README.md).
export const CHAPTERS = [['food', 0], ['street', 2.2], ['store', 4.8], ['people', 6.04], ['chilik', 9.24]];
export const chapterAt = time => CHAPTERS.reduce((index, [, start], i) => (time >= start ? i : index), 0);

const Hero = ({ showPlanningFacts = false } = {}) => {
  const { t, i18n } = useTranslation();
  const posterRef = useRef(null);
  const ambient = useAmbientVideo({ ...AMBIENT, posterRef });
  const { goToInquiry } = useNavigation();
  // Which chapter is on screen: follows the video's own clock (timeupdate, a few times a second), no extra loop.
  const [chapter, setChapter] = useState(0);
  useEffect(() => {
    const video = ambient.ref.current;
    if (!video) return undefined;
    const onTime = () => setChapter(chapterAt(video.currentTime));
    video.addEventListener('timeupdate', onTime);
    return () => video.removeEventListener('timeupdate', onTime);
  }, [ambient.ref]);
  const scrollToDateSelection = () => {
    if (goToInquiry) { goToInquiry(); return; }
    const section = document.getElementById('date-selection');
    settle(section);
    section?.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  };
  return (
    <header className="target-hero">
      <div className={`target-hero__visual${ambient.playing ? ' is-ambient-playing' : ''}`} aria-hidden="true">
        {/* The poster stays the LCP element; the video only fades in over it once it is playing. */}
        <picture>
          <source media="(max-width: 767px)" srcSet={AMBIENT.phonePoster} width="576" height="720" />
          <img ref={posterRef} className="target-hero__food" data-motion="hero-food" src={AMBIENT.poster} width="1280" height="720" fetchpriority="high" alt="" />
        </picture>
        <video ref={ambient.ref} className={`target-hero__food target-hero__ambient${ambient.playing ? ' is-playing' : ''}`} muted loop playsInline preload="none" disablePictureInPicture disableRemotePlayback tabIndex={-1} />
        <div className="target-hero__veil" />
      </div>
      <div className="target-hero__copy">
        <p className="target-eyebrow" data-motion="hero-line">{t('hero.badge')}</p>
        <h1 data-motion="hero-line"><span className="target-hero__keyword">{t('hero.keyword')}</span>{' '}{t('hero.title')}</h1>
        <p className="target-hero__subtitle" data-motion="hero-line">{t('hero.subtitle')}</p>
        <p className="target-hero__holiday"><strong>{hanukkahTourCopy(i18n?.resolvedLanguage || i18n?.language).headline}</strong></p>
        {showPlanningFacts && <ul className="target-hero__facts" aria-label={t('hero.planningFacts')}>
          {publicTourQuickFacts(i18n?.resolvedLanguage || i18n?.language || 'he').map(fact => <li key={fact}>{fact}</li>)}
        </ul>}
        <button onClick={scrollToDateSelection} className="target-button" data-motion="hero-cta">{bookingConversionCopy(i18n?.resolvedLanguage || i18n?.language || 'he').openAction}</button>
        <a className="target-terms" href="/terms">{t('header.terms')}</a>
      </div>
      <div className="target-hero__loop">
        <button type="button" className="target-hero__ambient-toggle" onClick={ambient.toggle} aria-label={t(ambient.on ? 'hero.ambientPause' : 'hero.ambientPlay')}>
          {ambient.on ? <Pause size={18} aria-hidden="true" /> : <Play size={18} aria-hidden="true" />}
        </button>
        {/* Where the loop is (decorative): always laid out, visible only while it is on, so it never shifts the control. */}
        <ol className={`target-hero__chapters${ambient.on ? '' : ' is-off'}`} aria-hidden="true">
          {CHAPTERS.map(([id], i) => <li key={id} className={i === chapter ? 'is-active' : undefined}><span>{t(`hero.chapters.${id}`)}</span></li>)}
        </ol>
      </div>

    </header>
  );
};
export default Hero;
