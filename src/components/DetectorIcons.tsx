import React from 'react';
import { DetectorId } from '../types';

export function ZeroGptIcon({ className = 'w-6 h-6' }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={className} fill="none" aria-hidden="true">
      <rect width="32" height="32" rx="8" fill="#0F172A" />
      <path
        d="M9 10.5H21.5L10.5 21.5H23"
        stroke="#38BDF8"
        strokeWidth="2.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="23.5" cy="9.5" r="2.2" fill="#22C55E" />
    </svg>
  );
}

export function IntentaIcon({ className = 'w-6 h-6' }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={className} fill="none" aria-hidden="true">
      <rect width="32" height="32" rx="8" fill="#4338CA" />
      <path
        d="M16 7.5V24.5"
        stroke="#FFFFFF"
        strokeWidth="3"
        strokeLinecap="round"
      />
      <path
        d="M10.5 11.5C12.3 9.7 14 9 16 9C18 9 19.7 9.7 21.5 11.5"
        stroke="#A5B4FC"
        strokeWidth="2.2"
        strokeLinecap="round"
      />
      <circle cx="16" cy="7.5" r="2.2" fill="#FDE047" />
    </svg>
  );
}

export function GetsolvedIcon({ className = 'w-6 h-6' }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={className} fill="none" aria-hidden="true">
      <rect width="32" height="32" rx="8" fill="#065F46" />
      <path
        d="M21.5 11.8A7 7 0 1 0 22.8 17.5H16.5"
        stroke="#FFFFFF"
        strokeWidth="2.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M14.5 17.5L17.2 20.2L22.5 14.5"
        stroke="#34D399"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function WhatsAppIcon({ className = 'w-5 h-5' }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={className} fill="none" aria-hidden="true">
      <circle cx="16" cy="16" r="15" fill="#25D366" />
      <path
        d="M22.3 19.2c-.3-.2-1.8-.9-2.1-1-.3-.1-.5-.2-.7.2-.2.3-.8 1-.9 1.2-.2.2-.3.2-.6.1-.3-.2-1.3-.5-2.5-1.5-.9-.8-1.5-1.8-1.7-2.1-.2-.3 0-.5.1-.6.1-.1.3-.3.5-.5.2-.2.2-.3.3-.5.1-.2 0-.4 0-.5-.1-.2-.7-1.6-.9-2.2-.2-.6-.5-.5-.7-.5h-.6c-.2 0-.5.1-.8.4-.3.3-1 1-1 2.4s1 2.8 1.2 3c.2.2 2 3.1 4.9 4.3.7.3 1.2.5 1.7.6.7.2 1.3.2 1.8.1.6-.1 1.8-.7 2-1.4.3-.7.3-1.3.2-1.4-.1-.2-.3-.3-.6-.4z"
        fill="#FFFFFF"
      />
    </svg>
  );
}

export function DetectorBrandIcon({
  detector,
  className = 'w-6 h-6',
}: {
  detector: DetectorId;
  className?: string;
}) {
  if (detector === 'zerogpt') return <ZeroGptIcon className={className} />;
  if (detector === 'intenta') return <IntentaIcon className={className} />;
  return <GetsolvedIcon className={className} />;
}
