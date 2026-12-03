import escapeStringRegexp from 'escape-string-regexp';
import React, { useCallback, useMemo, useRef, useState } from 'react';
import { Linking, View, ActivityIndicator, Text, Platform } from 'react-native';
import {
  OnShouldStartLoadWithRequest,
  ShouldStartLoadRequestEvent,
  WebViewError,
  WebViewErrorEvent,
  WebViewHttpErrorEvent,
  WebViewMessageEvent,
  WebViewNavigation,
  WebViewNavigationEvent,
  WebViewOpenWindowEvent,
  WebViewProgressEvent,
  WebViewRenderProcessGoneEvent,
  WebViewTerminatedEvent,
} from './WebViewTypes';
import styles from './WebView.styles';

const defaultOriginWhitelist = ['http://*', 'https://*'] as const;

const extractOrigin = (url: string): string => {
  const result = /^[A-Za-z][A-Za-z0-9+\-.]+:(\/\/)?[^/]*/.exec(url);
  return result === null ? '' : result[0];
};

const originWhitelistToRegex = (originWhitelist: string): string =>
  `^${escapeStringRegexp(originWhitelist).replace(/\\\*/g, '.*')}`;

const passesWhitelist = (compiledWhitelist: readonly string[], url: string) => {
  const origin = extractOrigin(url);
  return compiledWhitelist.some((x) => new RegExp(x).test(origin));
};

const compileWhitelist = (originWhitelist: readonly string[]): readonly string[] =>
  ['about:blank', ...(originWhitelist || [])].map(originWhitelistToRegex);

export type LoadingViewState = 'IDLE' | 'LOADING' | 'ERROR';

export interface LoadRecord {
  /** Monotonic id of the load; redirect hops keep the same record. */
  id: number;
  /** Latest URL observed for this load (the redirect landing URL included). */
  url: string;
}

/**
 * Minimal structural view of a navigation event used by the loading tracker.
 * Native containers report `isMainFrame` (Android) or `isTopFrame` (Apple)
 * when they can distinguish the main document from embedded documents.
 */
export interface LoadingNavigationEventLike {
  url: string;
  isMainFrame?: boolean;
  isTopFrame?: boolean;
}

/**
 * Whether a navigation event belongs to the main document.
 *
 * Events from older native containers (or platforms that only emit main-frame
 * lifecycle events) do not carry a frame flag, so they are treated as main
 * frame to preserve the previous behavior.
 */
export const isMainFrameNavigation = (event: LoadingNavigationEventLike): boolean => {
  if (typeof event.isMainFrame === 'boolean') {
    return event.isMainFrame;
  }
  if (typeof event.isTopFrame === 'boolean') {
    return event.isTopFrame;
  }
  return true;
};

/**
 * Owns the single load record that backs the loading overlay.
 *
 * One top-level load (including server redirects) is one record: the initial
 * start and every redirect-hop start continue the active record and only
 * update its URL, so the redirected landing URL no longer has to equal the
 * URL captured at the first start. Only a main-document finish closes the
 * record; completion events from embedded documents (iframes) are ignored.
 * Explicit back/forward/reload actions call `invalidate`/`restart` first so
 * late events from the previous load cannot drive the overlay.
 */
export class LoadingRecordTracker {
  private nextRecordId = 0;
  private record: LoadRecord | null = null;
  private recordVoided = false;
  private viewState: LoadingViewState;

  constructor(initialViewState: LoadingViewState = 'IDLE') {
    this.viewState = initialViewState;
  }

  get state(): LoadingViewState {
    return this.viewState;
  }

  get activeRecord(): LoadRecord | null {
    return this.record;
  }

  private openRecord(url: string): LoadRecord {
    this.nextRecordId += 1;
    this.record = { id: this.nextRecordId, url };
    this.recordVoided = false;
    return this.record;
  }

  /**
   * Main-frame load start. The first start opens a record; a later start for
   * the same load (a redirect hop) continues the record and follows the new
   * landing URL instead of opening a second one.
   */
  startMainLoad(url: string): LoadingViewState {
    if (this.record === null || this.recordVoided) {
      this.openRecord(url);
    } else {
      this.record = { ...this.record, url };
    }
    this.viewState = 'LOADING';
    return this.viewState;
  }

  /**
   * Main-document completion. The URL may be the final redirect landing URL,
   * so no URL equality check against the start URL is performed. A finish
   * arriving after the record was explicitly voided (back/reload) is ignored.
   */
  finishMainLoad(url: string): LoadingViewState {
    if (this.recordVoided) {
      return this.viewState;
    }
    if (this.record !== null) {
      this.record = { ...this.record, url };
    }
    this.viewState = 'IDLE';
    return this.viewState;
  }

  failMainLoad(): LoadingViewState {
    this.viewState = 'ERROR';
    return this.viewState;
  }

  /**
   * Void the active record before a back/forward/reload command. The next
   * main-frame start opens a fresh record; late finishes of the old record
   * are discarded.
   */
  invalidate(): void {
    this.record = null;
    this.recordVoided = true;
  }

  /** Begin an explicit new loading phase (reload or a navigation button). */
  restart(url = ''): LoadingViewState {
    this.openRecord(url);
    this.viewState = 'LOADING';
    return this.viewState;
  }

  /** Feed a native `onLoadingStart` event through the frame-aware rule. */
  handleLoadStart(event: LoadingNavigationEventLike): LoadingViewState {
    if (!isMainFrameNavigation(event)) {
      return this.viewState;
    }
    return this.startMainLoad(event.url);
  }

  /** Feed a native `onLoadingFinish` event through the frame-aware rule. */
  handleLoadFinish(event: LoadingNavigationEventLike): LoadingViewState {
    if (!isMainFrameNavigation(event)) {
      // Embedded document completion must not close the main load overlay.
      return this.viewState;
    }
    return this.finishMainLoad(event.url);
  }
}

const createOnShouldStartLoadWithRequest = (
  loadRequest: (shouldStart: boolean, url: string, lockIdentifier: number) => void,
  originWhitelist: readonly string[],
  onShouldStartLoadWithRequest?: OnShouldStartLoadWithRequest,
) => {
  return ({ nativeEvent }: ShouldStartLoadRequestEvent) => {
    let shouldStart = true;
    const { url, lockIdentifier } = nativeEvent;

    if (!passesWhitelist(compileWhitelist(originWhitelist), url)) {
      Linking.canOpenURL(url)
        .then(async (supported) => {
          if (supported) {
            return Linking.openURL(url);
          }
          console.warn(`Can't open url: ${url}`);
          return undefined;
        })
        .catch((e: unknown) => {
          console.warn('Error opening URL: ', e);
        });
      shouldStart = false;
    } else if (onShouldStartLoadWithRequest) {
      shouldStart = onShouldStartLoadWithRequest(nativeEvent);
    }

    loadRequest(shouldStart, url, lockIdentifier);
  };
};

const defaultRenderLoading = () => (
  <View style={styles.loadingOrErrorView}>
    <ActivityIndicator />
  </View>
);
const defaultRenderError = (
  errorDomain: string | undefined,
  errorCode: number,
  errorDesc: string,
) => (
  <View style={styles.loadingOrErrorView}>
    <Text style={styles.errorTextTitle}>{'Error loading page'}</Text>
    <Text style={styles.errorText}>{`Domain: ${errorDomain}`}</Text>
    <Text style={styles.errorText}>{`Error Code: ${errorCode}`}</Text>
    <Text style={styles.errorText}>{`Description: ${errorDesc}`}</Text>
  </View>
);

export {
  defaultOriginWhitelist,
  createOnShouldStartLoadWithRequest,
  defaultRenderLoading,
  defaultRenderError,
};

export const useWebViewLogic = ({
  startInLoadingState,
  onNavigationStateChange,
  onLoadStart,
  onLoad,
  onLoadProgress,
  onLoadEnd,
  onError,
  onLoadSubResourceError,
  onHttpErrorProp,
  onMessageProp,
  onOpenWindowProp,
  onRenderProcessGoneProp,
  onContentProcessDidTerminateProp,
  originWhitelist,
  onShouldStartLoadWithRequestProp,
  onShouldStartLoadWithRequestCallback,
}: {
  startInLoadingState?: boolean;
  onNavigationStateChange?: (event: WebViewNavigation) => void;
  onLoadStart?: (event: WebViewNavigationEvent) => void;
  onLoad?: (event: WebViewNavigationEvent) => void;
  onLoadProgress?: (event: WebViewProgressEvent) => void;
  onLoadEnd?: (event: WebViewNavigationEvent | WebViewErrorEvent) => void;
  onError?: (event: WebViewErrorEvent) => void;
  onLoadSubResourceError?: (event: WebViewErrorEvent) => void;
  onHttpErrorProp?: (event: WebViewHttpErrorEvent) => void;
  onMessageProp?: (event: WebViewMessageEvent) => void;
  onOpenWindowProp?: (event: WebViewOpenWindowEvent) => void;
  onRenderProcessGoneProp?: (event: WebViewRenderProcessGoneEvent) => void;
  onContentProcessDidTerminateProp?: (event: WebViewTerminatedEvent) => void;
  originWhitelist: readonly string[];
  onShouldStartLoadWithRequestProp?: OnShouldStartLoadWithRequest;
  onShouldStartLoadWithRequestCallback: (
    shouldStart: boolean,
    url: string,
    lockIdentifier?: number,
  ) => void;
}) => {
  const [viewState, setViewState] = useState<'IDLE' | 'LOADING' | 'ERROR'>(
    startInLoadingState ? 'LOADING' : 'IDLE',
  );
  const [lastErrorEvent, setLastErrorEvent] = useState<WebViewError | null>(null);
  const loadingRecordTrackerRef = useRef<LoadingRecordTracker | null>(null);
  if (loadingRecordTrackerRef.current === null) {
    loadingRecordTrackerRef.current = new LoadingRecordTracker(
      startInLoadingState ? 'LOADING' : 'IDLE',
    );
  }
  // The built-in loading overlay is opt-in via `startInLoadingState`; explicit
  // reload/back actions re-arm it even when the prop was not set.
  const loadingOverlayArmedRef = useRef<boolean>(startInLoadingState ?? false);

  const updateNavigationState = useCallback(
    (event: WebViewNavigationEvent) => {
      onNavigationStateChange?.(event.nativeEvent);
    },
    [onNavigationStateChange],
  );

  const onLoadingStart = useCallback(
    (event: WebViewNavigationEvent) => {
      const nextPhase = loadingRecordTrackerRef.current?.handleLoadStart(event.nativeEvent);
      if (nextPhase === 'LOADING') {
        setViewState((previousViewState) =>
          previousViewState === 'IDLE' && !loadingOverlayArmedRef.current ? 'IDLE' : 'LOADING',
        );
      }

      onLoadStart?.(event);
      updateNavigationState(event);
    },
    [onLoadStart, updateNavigationState],
  );

  const onLoadingError = useCallback(
    (event: WebViewErrorEvent) => {
      event.persist();
      if (onError) {
        onError(event);
      } else {
        console.warn('Encountered an error loading page', event.nativeEvent);
      }
      onLoadEnd?.(event);
      if (event.isDefaultPrevented()) {
        return;
      }
      loadingRecordTrackerRef.current?.failMainLoad();
      setViewState('ERROR');
      setLastErrorEvent(event.nativeEvent);
    },
    [onError, onLoadEnd],
  );

  const onLoadingSubResourceError = useCallback(
    (event: WebViewErrorEvent) => {
      onLoadSubResourceError?.(event);
    },
    [onLoadSubResourceError],
  );

  const onHttpError = useCallback(
    (event: WebViewHttpErrorEvent) => {
      onHttpErrorProp?.(event);
    },
    [onHttpErrorProp],
  );

  // Android Only
  const onRenderProcessGone = useCallback(
    (event: WebViewRenderProcessGoneEvent) => {
      onRenderProcessGoneProp?.(event);
    },
    [onRenderProcessGoneProp],
  );
  // !Android Only

  // iOS Only
  const onContentProcessDidTerminate = useCallback(
    (event: WebViewTerminatedEvent) => {
      onContentProcessDidTerminateProp?.(event);
    },
    [onContentProcessDidTerminateProp],
  );
  // !iOS Only

  const onLoadingFinish = useCallback(
    (event: WebViewNavigationEvent) => {
      onLoad?.(event);
      onLoadEnd?.(event);
      // Only the main-document completion closes the loading layer; redirect
      // landing URLs are tracked on the same record, so no URL equality
      // check against the start URL is needed. Embedded-frame finish events
      // leave the overlay untouched.
      const nextPhase = loadingRecordTrackerRef.current?.handleLoadFinish(event.nativeEvent);
      if (nextPhase === 'IDLE') {
        setViewState('IDLE');
      }
      updateNavigationState(event);
    },
    [onLoad, onLoadEnd, updateNavigationState],
  );

  const invalidateLoadRecord = useCallback(() => {
    loadingRecordTrackerRef.current?.invalidate();
  }, []);

  const restartLoading = useCallback(() => {
    loadingOverlayArmedRef.current = true;
    loadingRecordTrackerRef.current?.restart();
    setViewState('LOADING');
  }, []);

  const onMessage = useCallback(
    (event: WebViewMessageEvent) => {
      onMessageProp?.(event);
    },
    [onMessageProp],
  );

  const onLoadingProgress = useCallback(
    (event: WebViewProgressEvent) => {
      const {
        nativeEvent: { progress },
      } = event;
      // patch for Android only
      if (Platform.OS === 'android' && progress === 1) {
        setViewState((prevViewState) => (prevViewState === 'LOADING' ? 'IDLE' : prevViewState));
      }
      // !patch for Android only
      onLoadProgress?.(event);
    },
    [onLoadProgress],
  );

  const onShouldStartLoadWithRequest = useMemo(
    () =>
      createOnShouldStartLoadWithRequest(
        onShouldStartLoadWithRequestCallback,
        originWhitelist,
        onShouldStartLoadWithRequestProp,
      ),
    [originWhitelist, onShouldStartLoadWithRequestProp, onShouldStartLoadWithRequestCallback],
  );

  const onOpenWindow = useCallback(
    (event: WebViewOpenWindowEvent) => {
      onOpenWindowProp?.(event);
    },
    [onOpenWindowProp],
  );

  return {
    onShouldStartLoadWithRequest,
    onLoadingStart,
    onLoadingProgress,
    onLoadingError,
    onLoadingSubResourceError,
    onLoadingFinish,
    onHttpError,
    onRenderProcessGone,
    onContentProcessDidTerminate,
    onMessage,
    onOpenWindow,
    viewState,
    setViewState,
    invalidateLoadRecord,
    restartLoading,
    lastErrorEvent,
  };
};
