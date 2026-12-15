# Firebase / Play services 는 consumer rules 를 포함한다.
# NAVER Maps SDK 는 consumer rules 를 포함하지만, 리플렉션 경고 억제
-dontwarn com.naver.maps.**
# 배포 빌드에서 Log.d / Log.v 제거 (위치 데이터가 로그에 남지 않도록)
-assumenosideeffects class android.util.Log {
    public static int v(...);
    public static int d(...);
}
