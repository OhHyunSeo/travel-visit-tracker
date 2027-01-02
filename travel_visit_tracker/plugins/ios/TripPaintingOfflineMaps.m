#import <React/RCTBridgeModule.h>
#import "TripPainting-Swift.h"

@interface TripPaintingOfflineMaps : NSObject <RCTBridgeModule>
@end

@implementation TripPaintingOfflineMaps

RCT_EXPORT_MODULE()

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(isCacheOnly) {
  return @([TripPaintingMapBootstrap isCacheOnly]);
}

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(completedMapReadsAreProtected) {
  return @([TripPaintingMapBootstrap completedMapReadsAreProtected]);
}

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(canStartPreparedPack) {
  return @([TripPaintingMapProvisioning canStartPreparedPack]);
}

RCT_REMAP_METHOD(validateDownloadScope,
                 validateDownloadScope:(NSString *)scopeJSON
                 styleJSON:(NSString *)styleJSON
                 metadataJSON:(NSString *)metadataJSON
                 resolver:(RCTPromiseResolveBlock)resolve
                 rejecter:(RCTPromiseRejectBlock)reject) {
  resolve(@(scopeJSON && styleJSON && metadataJSON &&
            [TripPaintingMapBootstrap validateDownloadScope:scopeJSON styleJSON:styleJSON metadataJSON:metadataJSON]));
}

RCT_REMAP_METHOD(registerPreparedStyle,
                 registerPreparedStyle:(NSString *)scopeJSON
                 styleJSON:(NSString *)styleJSON
                 metadataJSON:(NSString *)metadataJSON
                 resolver:(RCTPromiseResolveBlock)resolve
                 rejecter:(RCTPromiseRejectBlock)reject) {
  resolve(scopeJSON && styleJSON && metadataJSON ?
            [TripPaintingMapBootstrap registerPreparedStyle:scopeJSON styleJSON:styleJSON metadataJSON:metadataJSON] : nil);
}

RCT_REMAP_METHOD(prepareInactivePack,
                 prepareInactivePack:(NSString *)styleJSON
                 metadataJSON:(NSString *)metadataJSON
                 resolver:(RCTPromiseResolveBlock)resolve
                 rejecter:(RCTPromiseRejectBlock)reject) {
  if (!styleJSON || !metadataJSON) {
    resolve(@{ @"kind": @"unavailable" });
    return;
  }
  [TripPaintingMapProvisioning prepareInactivePack:styleJSON metadataJSON:metadataJSON
                                         completion:^(NSDictionary<NSString *, NSString *> *result) {
    resolve(result);
  }];
}

RCT_REMAP_METHOD(inspectUnboundPreparation,
                 inspectUnboundPreparation:(NSString *)styleJSON
                 metadataJSON:(NSString *)metadataJSON
                 resolver:(RCTPromiseResolveBlock)resolve
                 rejecter:(RCTPromiseRejectBlock)reject) {
  if (!styleJSON || !metadataJSON) {
    resolve(@{ @"kind": @"unavailable" });
    return;
  }
  [TripPaintingMapProvisioning inspectUnboundPreparation:styleJSON metadataJSON:metadataJSON
                                              completion:^(NSDictionary<NSString *, NSString *> *result) {
    resolve(result);
  }];
}

RCT_REMAP_METHOD(resolveCompletedPackStyle,
                 resolveCompletedPackStyle:(NSString *)packId
                 styleJSON:(NSString *)styleJSON
                 metadataJSON:(NSString *)metadataJSON
                 resolver:(RCTPromiseResolveBlock)resolve
                 rejecter:(RCTPromiseRejectBlock)reject) {
  if (!packId || !styleJSON || !metadataJSON) {
    resolve(@{ @"kind": @"unavailable" });
    return;
  }
  [TripPaintingMapProvisioning resolveCompletedPackStyle:packId styleJSON:styleJSON
                                            metadataJSON:metadataJSON
                                             completion:^(NSDictionary<NSString *, NSString *> *result) {
    resolve(result);
  }];
}

RCT_REMAP_METHOD(startPreparedPack,
                 startPreparedPack:(NSString *)packId
                 styleJSON:(NSString *)styleJSON
                 metadataJSON:(NSString *)metadataJSON
                 resolver:(RCTPromiseResolveBlock)resolve
                 rejecter:(RCTPromiseRejectBlock)reject) {
  if (!packId || !styleJSON || !metadataJSON) {
    resolve(@{ @"kind": @"unavailable" });
    return;
  }
  [TripPaintingMapProvisioning startPreparedPack:packId styleJSON:styleJSON
                                     metadataJSON:metadataJSON
                                      completion:^(NSDictionary<NSString *, NSString *> *result) {
    resolve(result);
  }];
}

RCT_REMAP_METHOD(stopPreparedPack,
                 stopPreparedPack:(NSString *)packId
                 resolver:(RCTPromiseResolveBlock)resolve
                 rejecter:(RCTPromiseRejectBlock)reject) {
  if (!packId) {
    resolve(@{ @"kind": @"unavailable" });
    return;
  }
  [TripPaintingMapProvisioning stopPreparedPack:packId
                                     completion:^(NSDictionary<NSString *, NSString *> *result) {
    resolve(result);
  }];
}

RCT_REMAP_METHOD(storageFullForPack,
                 storageFullForPack:(NSString *)packId
                 resolver:(RCTPromiseResolveBlock)resolve
                 rejecter:(RCTPromiseRejectBlock)reject) {
  if (!packId) {
    resolve(@NO);
    return;
  }
  [TripPaintingMapProvisioning storageFullForPack:packId completion:^(BOOL storageFull) {
    resolve(@(storageFull));
  }];
}

RCT_REMAP_METHOD(removeStoredPack,
                 removeStoredPack:(NSString *)packId
                 styleJSON:(NSString *)styleJSON
                 metadataJSON:(NSString *)metadataJSON
                 resolver:(RCTPromiseResolveBlock)resolve
                 rejecter:(RCTPromiseRejectBlock)reject) {
  if (!packId || !styleJSON || !metadataJSON) {
    resolve(@{ @"kind": @"unavailable" });
    return;
  }
  [TripPaintingMapProvisioning removeStoredPack:packId styleJSON:styleJSON
                                    metadataJSON:metadataJSON
                                     completion:^(NSDictionary<NSString *, NSString *> *result) {
    resolve(result);
  }];
}

@end
